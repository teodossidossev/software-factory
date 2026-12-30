// scripts/worklog: activity.mjs on a temporary home with fixture transcripts, a fixture Git
// repository, fixture jobs and a fixture workspaces.json; propose.sh and learn.sh with a fake
// claude on PATH that records its argv, stdin and cwd; the hook template run with python3; and a
// scan of the scripts and the guide for personal paths and ticket keys.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SCRIPTS = join(ROOT, 'scripts', 'worklog');
const ACTIVITY = join(SCRIPTS, 'activity.mjs');
const PROPOSE = join(SCRIPTS, 'propose.sh');
const LEARN = join(SCRIPTS, 'learn.sh');
const HOOK = join(SCRIPTS, 'jira-worklog-hook.py');

const DAY = '2026-03-03';
const TZ = 'Asia/Tokyo';

const DEFAULT_ALLOW = 'mcp__claude_ai_Google_Calendar__list_events,mcp__atlassian__searchJiraIssuesUsingJql,mcp__atlassian__executeRead,Read,Grep,Glob';
const DEFAULT_DENY = 'Bash,Write,Edit,NotebookEdit,WebFetch,WebSearch,Task,mcp__atlassian__executeWrite,mcp__atlassian__executeDestructive';
const ATLASSIAN_CONFIG = JSON.stringify({ mcpServers: { atlassian: { type: 'http', url: 'https://mcp.atlassian.com/v2/mcp', alwaysLoad: true } } });
// claude's argv; mcpConfig: whether the script passes the Atlassian server itself (--mcp-config).
const claudeArgv = (allow: string, deny: string, mcpConfig = true): string[] => [
  '-p', '--output-format', 'stream-json', '--verbose', '--setting-sources', '', '--permission-mode', 'dontAsk',
  ...(mcpConfig ? ['--mcp-config', ATLASSIAN_CONFIG] : []),
  '--allowedTools', allow, '--disallowedTools', deny,
];

// A bin directory with only what the scripts need (no claude), so no real claude ever runs.
function minimalBin(dir: string): string {
  mkdirSync(dir, { recursive: true });
  symlinkSync(process.execPath, join(dir, 'node'));
  for (const tool of ['bash', 'git', 'dirname']) {
    const path = execFileSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim();
    symlinkSync(path, join(dir, tool));
  }
  return dir;
}

// The fake claude: records {argv, input, cwd} as one line of FAKE_CLAUDE_LOG and prints the file
// FAKE_CLAUDE_ANSWER, exiting with FAKE_CLAUDE_EXIT.
// With FAKE_CLAUDE_HOLD set it writes its pid there and waits for a signal, noting it in
// FAKE_CLAUDE_HOLD.signal.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
const input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ argv: process.argv.slice(2), input, cwd: process.cwd() }) + '\\n');
if (process.env.FAKE_CLAUDE_HOLD) {
  process.on('SIGTERM', () => { fs.writeFileSync(process.env.FAKE_CLAUDE_HOLD + '.signal', 'SIGTERM'); process.exit(143); });
  fs.writeFileSync(process.env.FAKE_CLAUDE_HOLD, String(process.pid));
  setInterval(() => {}, 1000);
  return;
}
process.stdout.write(fs.readFileSync(process.env.FAKE_CLAUDE_ANSWER, 'utf8'));
if (process.env.FAKE_CLAUDE_STDERR) process.stderr.write(process.env.FAKE_CLAUDE_STDERR);
process.exit(Number(process.env.FAKE_CLAUDE_EXIT || 0));
`;

interface Home {
  dir: string;
  config: string;
  state: string;
  claude: string;
  env: NodeJS.ProcessEnv;
  log: string;
  answer: (stdout: string) => void;
  calls: () => Array<{ argv: string[]; input: string; cwd: string }>;
}

// Every temporary home, removed once the file's tests ended.
const homes: string[] = [];
after(() => {
  for (const dir of homes) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function newHome(options: { claude?: boolean } = {}): Home {
  const dir = mkdtempSync(join(tmpdir(), 'sf-worklog-'));
  homes.push(dir);
  const bin = minimalBin(join(dir, 'bin'));
  const fakeBin = join(dir, 'fake-bin');
  mkdirSync(fakeBin);
  writeFileSync(join(fakeBin, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
  const config = join(dir, 'config');
  const state = join(dir, 'state');
  const claude = join(dir, 'claude');
  mkdirSync(config);
  const log = join(dir, 'claude.log');
  const answerFile = join(dir, 'answer');
  writeFileSync(log, '');
  writeFileSync(answerFile, '');
  const env: NodeJS.ProcessEnv = {
    PATH: options.claude === false ? bin : `${fakeBin}:${bin}`,
    HOME: dir,
    TZ,
    LANG: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    SF_CONFIG_DIR: config,
    SF_STATE_DIR: state,
    CLAUDE_CONFIG_DIR: claude,
    FAKE_CLAUDE_LOG: log,
    FAKE_CLAUDE_ANSWER: answerFile,
  };
  return {
    dir, config, state, claude, env, log,
    answer: (stdout) => writeFileSync(answerFile, stdout),
    calls: () => readFileSync(log, 'utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line)),
  };
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv, input = ''): { status: number | null; stdout: string; stderr: string } {
  // Long ranges print megabytes: spawnSync's default buffer (1 MiB) would cut them.
  const result = spawnSync(command, args, { env, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// claude's stream-json output: the init event with servers as its mcp_servers, then a result event.
type McpServer = { name: string; status: string };
const resultLine = (result: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, session_id: 's', ...extra });
const initLine = (servers: McpServer[]): string => JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: servers });
const stream = (servers: McpServer[], result: string, extra: Record<string, unknown> = {}): string =>
  `${initLine(servers)}\n${resultLine(result, extra)}\n`;
// The default servers, the calendar under the name claude.ai gives it (matched as claude_ai_Google_Calendar).
const DEFAULT_SERVERS: McpServer[] = [{ name: 'atlassian', status: 'connected' }, { name: 'claude.ai Google Calendar', status: 'connected' }];
const envelope = (result: string, extra: Record<string, unknown> = {}): string => stream(DEFAULT_SERVERS, result, extra);
const notConnected = (name: string, status: string): string =>
  `The MCP server "${name}" is not connected (${status}): sign in to it in Claude Code (/mcp in an interactive session), then run again.\n`;

const writeRules = (home: Home, text: string): void => writeFileSync(join(home.config, 'worklog-rules.md'), text);
const RULES = '# Worklog rules\n\n- A working day is 8h.\n';

// ---------------------------------------------------------------------------------------------
// The activity fixture.

const at = (time: string): string => new Date(`${time}+09:00`).toISOString();

function gitAt(repo: string, time: string, args: string[], author = 'me@example.com'): void {
  const date = `${time}+09:00`;
  execFileSync('git', ['-C', repo, ...args], {
    env: {
      PATH: process.env.PATH, HOME: repo, GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: author, GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: 'Me', GIT_COMMITTER_EMAIL: 'me@example.com', GIT_COMMITTER_DATE: date,
    },
    stdio: 'ignore',
  });
}

function transcriptLine(fields: Record<string, unknown>): string {
  return JSON.stringify({ type: 'user', sessionId: 's1', timestamp: at('2026-03-03T13:00:00'), ...fields });
}

// A home with a registered Git repository, a job and transcripts, all on DAY in Tokyo time.
function activityHome(): Home {
  const home = newHome();
  const repo = join(home.dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'Me@Example.com']);
  gitAt(repo, '2026-03-02T10:00:00', ['commit', '-q', '--allow-empty', '-m', 'Initial']);
  gitAt(repo, '2026-03-03T08:30:00', ['checkout', '-q', '-b', 'ABC-12-login']);
  gitAt(repo, '2026-03-03T09:00:00', ['commit', '-q', '--allow-empty', '-m', 'Fix login']);
  gitAt(repo, '2026-03-03T10:30:00', ['checkout', '-q', 'main']);
  gitAt(repo, '2026-03-03T11:00:00', ['commit', '-q', '--allow-empty', '-m', 'XYZ-41: own work', '-m', 'Body on UTF-8.']);
  gitAt(repo, '2026-03-03T12:00:00', ['commit', '-q', '--allow-empty', '-m', 'XYZ-40 theirs'], 'other@example.com');
  writeFileSync(join(home.config, 'workspaces.json'), JSON.stringify({ workspaces: { demo: { read_checkout: repo }, gone: { read_checkout: join(home.dir, 'gone') } } }));

  const job = join(home.state, 'jobs', 'demo', 'ABC-12');
  mkdirSync(job, { recursive: true });
  writeFileSync(join(job, 'job.json'), JSON.stringify({ workspace: 'demo', ticket: 'ABC-12', branch: 'ABC-12-login' }));
  writeFileSync(join(job, 'events.jsonl'), [
    JSON.stringify({ ts: at('2026-03-03T10:00:00'), iteration: 0, state: { from: null, to: 'running' } }),
    JSON.stringify({ ts: at('2026-03-03T10:05:00'), iteration: 1, message: { type: 'assistant', text: 'XYZ-77' } }),
    JSON.stringify({ ts: at('2026-03-03T10:10:00'), iteration: 1, state: { from: 'running', to: 'reviewing' } }),
    JSON.stringify({ ts: at('2026-03-04T10:00:00'), iteration: 1, state: { from: 'reviewing', to: 'ready' } }),
    '{"ts": "torn',
  ].join('\n'));

  const project = join(home.claude, 'projects', '-repo');
  mkdirSync(project, { recursive: true });
  const worktree = join(home.state, 'worktrees', 'demo', 'XYZ-7');
  writeFileSync(join(project, 'a.jsonl'), [
    transcriptLine({ uuid: 'u1', entrypoint: 'cli', gitBranch: 'ABC-12-login', message: { role: 'user', content: 'Please look at the login form' } }),
    transcriptLine({ uuid: 'u2', entrypoint: 'cli', timestamp: at('2026-03-03T07:00:00'), message: { role: 'user', content: [{ type: 'text', text: 'Start on ABC-12' }] } }),
    transcriptLine({ uuid: 'u3', entrypoint: 'cli', isSidechain: true, message: { role: 'user', content: 'Subagent on ABC-90' } }),
    transcriptLine({ uuid: 'u4', entrypoint: 'cli', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ABC-91' }] } }),
    transcriptLine({ uuid: 'u5', entrypoint: 'sdk-ts', timestamp: at('2026-03-03T18:00:00'), message: { role: 'user', content: 'Job prompt for XYZ-5' } }),
    transcriptLine({ uuid: 'u6', entrypoint: 'sdk-cli', timestamp: at('2026-03-03T18:00:00'), message: { role: 'user', content: 'Proposal for XYZ-6' } }),
    transcriptLine({ uuid: 'u7', cwd: worktree, timestamp: at('2026-03-03T18:00:00'), message: { role: 'user', content: 'Old job prompt XYZ-7' } }),
    transcriptLine({ uuid: 'u8', cwd: '/home/user/project', timestamp: at('2026-03-03T14:00:00'), message: { role: 'user', content: 'XYZ-8 needs UTF-8 and SHA-256' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', entrypoint: 'cli', timestamp: at('2026-03-03T18:00:00'), message: { role: 'assistant', content: 'ABC-92' } }),
    'not json',
  ].join('\n'));
  // A resumed session repeats u1 under the same uuid: it counts once.
  writeFileSync(join(project, 'b.jsonl'), transcriptLine({ uuid: 'u1', entrypoint: 'cli', gitBranch: 'ABC-12-login', message: { role: 'user', content: 'Please look at the login form' } }));
  return home;
}

const ticket = (key: string, signals: { commits: number; messages: number; jobs: number; reflog: number }) => ({
  key, weight: 3 * signals.commits + signals.messages + signals.jobs + 0.5 * signals.reflog, signals,
});

test('activity.mjs --json: own commits, the HEAD reflog, job state changes and typed messages per ticket, in the documented shape', () => {
  const home = activityHome();
  const result = run(ACTIVITY, ['2026-03-02', DAY, '--json'], home.env);
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  assert.equal(result.stdout.split('\n').length, 2, 'one JSON line');
  assert.deepEqual(JSON.parse(result.stdout), {
    from: '2026-03-02',
    to: DAY,
    tz: TZ,
    days: [
      { date: '2026-03-02', first: '10:00', last: '10:00', tickets: [] },
      {
        date: DAY,
        first: '07:00',
        last: '14:00',
        tickets: [
          // The branch name of the commit, the checkout to the branch, the job, two typed messages
          // (the gitBranch of one, the text of the other); u1 again in b.jsonl does not count twice.
          ticket('ABC-12', { commits: 1, messages: 2, jobs: 2, reflog: 1 }),
          ticket('XYZ-41', { commits: 1, messages: 0, jobs: 0, reflog: 1 }),
          ticket('XYZ-8', { commits: 0, messages: 1, jobs: 0, reflog: 0 }),
          // Another author's commit is not the user's own; making it is a reflog entry of the checkout.
          ticket('XYZ-40', { commits: 0, messages: 0, jobs: 0, reflog: 1 }),
        ],
      },
    ],
  });
});

test('activity.mjs: sidechains, tool results, sdk-ts and sdk-cli entries, worktree sessions and assistant messages do not count; UTF-8 and SHA-256 are not tickets', () => {
  const home = activityHome();
  const day = JSON.parse(run(ACTIVITY, [DAY, '--json'], home.env).stdout).days[0];
  const keys = day.tickets.map((entry: { key: string }) => entry.key);
  for (const excluded of ['ABC-90', 'ABC-91', 'ABC-92', 'XYZ-5', 'XYZ-6', 'XYZ-7', 'XYZ-77', 'UTF-8', 'SHA-256']) {
    assert.ok(!keys.includes(excluded), `${excluded} must not count`);
  }
  // The excluded entries at 18:00 do not move the day's last activity.
  assert.equal(day.last, '14:00');
});

test('activity.mjs: the day bounds follow the local time zone', () => {
  const home = activityHome();
  // 07:00 in Tokyo is 22:00 UTC of the day before: in UTC the early message is not on DAY.
  const utc = JSON.parse(run(ACTIVITY, [DAY, '--json'], { ...home.env, TZ: 'UTC' }).stdout);
  assert.equal(utc.tz, 'UTC');
  const abc = utc.days[0].tickets.find((entry: { key: string }) => entry.key === 'ABC-12');
  assert.equal(abc.signals.messages, 1);
  // The commit at 09:00 in Tokyo; the checkout at 08:30 in Tokyo is 23:30 UTC of the day before.
  assert.equal(utc.days[0].first, '00:00');
  assert.equal(abc.signals.reflog, 0);
  const before = JSON.parse(run(ACTIVITY, ['2026-03-02', '--json'], { ...home.env, TZ: 'UTC' }).stdout).days[0];
  assert.ok(before.tickets.some((entry: { key: string; signals: { messages: number } }) => entry.key === 'ABC-12' && entry.signals.messages === 1));
});

test('activity.mjs: the rules\' projects limit the prefixes; the text output is one line per day', () => {
  const home = activityHome();
  writeRules(home, '---\nprojects: [ABC]\n---\n# Rules\n');
  const day = JSON.parse(run(ACTIVITY, [DAY, '--json'], home.env).stdout).days[0];
  assert.deepEqual(day.tickets.map((entry: { key: string }) => entry.key), ['ABC-12']);
  const text = run(ACTIVITY, ['2026-03-01', DAY], home.env);
  assert.equal(text.status, 0);
  assert.equal(text.stdout, '2026-03-01  no activity\n2026-03-02  10:00-10:00  no tickets\n2026-03-03  07:00-14:00  ABC-12 7.5\n');
});

test('activity.mjs: invalid dates and arguments exit non-zero with one line', () => {
  const home = newHome();
  for (const args of [[], ['2026-02-30'], ['tomorrow'], [DAY, '2026-03-01'], [DAY, '--text']]) {
    const result = run(ACTIVITY, args, home.env);
    assert.notEqual(result.status, 0, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^[^\n]+\n$/, args.join(' '));
  }
});

test('activity.mjs: a range of any length is read, every day of it listed', () => {
  const home = activityHome();
  const result = run(ACTIVITY, ['2019-12-31', DAY, '--json'], home.env);
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  const days: Array<{ date: string; first: string | null; tickets: Array<{ key: string }> }> = JSON.parse(result.stdout).days;
  assert.equal(days.length, (localDay(DAY) - localDay('2019-12-31')) / 86_400_000 + 1);
  assert.deepEqual([days[0]?.date, days[60]?.date, days.at(-1)?.date], ['2019-12-31', '2020-02-29', DAY]);
  assert.deepEqual(days.filter((day) => day.first !== null).map((day) => day.date), ['2026-03-02', DAY]);
  assert.ok(days.at(-1)?.tickets.some((entry) => entry.key === 'ABC-12'));
  // From before 1973, when Git would misread the start as --since=@<seconds>, the commits still count.
  const early = run(ACTIVITY, ['1969-12-31', DAY, '--json'], home.env);
  assert.equal(early.stderr, '');
  const last = JSON.parse(early.stdout).days.at(-1);
  assert.equal(last.date, DAY);
  assert.equal(last.tickets.find((entry: { key: string }) => entry.key === 'ABC-12')?.signals.commits, 1);
});

test('activity.mjs: dates run from 0000-01-01 to 9999-12-31, the years before 1000 included', async () => {
  const { addDays, dayStart, localDate } = await import(pathToFileURL(ACTIVITY).href);
  for (const date of ['0000-01-01', '0000-02-29', '0001-01-01', '0099-12-31', '0999-06-15', '9999-12-31']) {
    assert.equal(localDate(dayStart(date)), date);
  }
  for (const date of ['0001-02-29', '0099-13-01', '99-12-31']) {
    assert.equal(dayStart(date), undefined, date);
  }
  assert.equal(localDate(addDays(dayStart('0099-12-31'), 1)), '0100-01-01');
  assert.equal(localDate(addDays(dayStart('2026-03-01'), -1)), '2026-02-28');
  const home = newHome();
  const result = run(ACTIVITY, ['0099-12-30', '0100-01-01', '--json'], home.env);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout).days.map((day: { date: string }) => day.date), ['0099-12-30', '0099-12-31', '0100-01-01']);
});

test('activity.mjs: a commit keeps the key of the branch it was made on, whatever other refs reach it; a branch\'s base is not its own', () => {
  const home = newHome();
  const repo = join(home.dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'me@example.com']);
  const commit = (time: string, message: string) => gitAt(repo, time, ['commit', '-q', '--allow-empty', '-m', message]);
  commit('2026-03-02T10:00:00', 'Initial');
  // An own commit on main before any branch: no branch made from main later claims it.
  commit('2026-03-03T08:00:00', 'Tidy the base');
  // Merged with a merge commit, the branch kept, and another name (with no key) for its tip,
  // which git log --source may report for the commit instead.
  gitAt(repo, '2026-03-03T08:30:00', ['checkout', '-q', '-b', 'ABC-12-login']);
  commit('2026-03-03T09:00:00', 'Fix login');
  gitAt(repo, '2026-03-03T09:10:00', ['branch', 'aaa-alias']);
  gitAt(repo, '2026-03-03T09:20:00', ['checkout', '-q', 'main']);
  commit('2026-03-03T09:30:00', 'Base work');
  gitAt(repo, '2026-03-03T10:00:00', ['merge', '-q', '--no-ff', 'ABC-12-login', '-m', 'Merge the login fix']);
  // Merged by a fast-forward: only the branch's reflog tells its commit from main's.
  gitAt(repo, '2026-03-03T10:30:00', ['checkout', '-q', '-b', 'XYZ-41-polish']);
  commit('2026-03-03T11:00:00', 'Polish');
  gitAt(repo, '2026-03-03T11:10:00', ['checkout', '-q', 'main']);
  gitAt(repo, '2026-03-03T11:20:00', ['merge', '-q', '--ff-only', 'XYZ-41-polish']);
  // A new branch with no commit of its own reaches all of main's.
  gitAt(repo, '2026-03-03T11:30:00', ['branch', 'XYZ-50-new']);
  // Remote branches (no reflog of their commits): one merged with a merge commit, one open.
  gitAt(repo, '2026-03-03T12:00:00', ['checkout', '-q', '--detach']);
  commit('2026-03-03T12:10:00', 'Remote work');
  gitAt(repo, '2026-03-03T12:10:00', ['update-ref', 'refs/remotes/origin/XYZ-60-sync', 'HEAD']);
  gitAt(repo, '2026-03-03T12:20:00', ['checkout', '-q', 'main']);
  gitAt(repo, '2026-03-03T12:30:00', ['merge', '-q', '--no-ff', 'origin/XYZ-60-sync', '-m', 'Merge the remote work']);
  gitAt(repo, '2026-03-03T12:35:00', ['checkout', '-q', '--detach']);
  commit('2026-03-03T12:40:00', 'Open work');
  gitAt(repo, '2026-03-03T12:40:00', ['update-ref', 'refs/remotes/origin/XYZ-70-open', 'HEAD']);
  gitAt(repo, '2026-03-03T12:50:00', ['checkout', '-q', 'main']);
  // A remote branch merged by a fast-forward, then another name with no key for its tip: both
  // refs point at its commit, and only the reflogs' times tell the branch was there first.
  gitAt(repo, '2026-03-03T13:00:00', ['checkout', '-q', '--detach']);
  commit('2026-03-03T13:10:00', 'Remote fast-forward work');
  gitAt(repo, '2026-03-03T13:10:00', ['update-ref', 'refs/remotes/origin/XYZ-80-ff', 'HEAD']);
  gitAt(repo, '2026-03-03T13:20:00', ['checkout', '-q', 'main']);
  gitAt(repo, '2026-03-03T13:30:00', ['merge', '-q', '--ff-only', 'origin/XYZ-80-ff']);
  gitAt(repo, '2026-03-03T13:40:00', ['update-ref', 'refs/remotes/origin/release', 'origin/XYZ-80-ff']);
  // A remote branch started at main's tip, with no commit of its own: main was there first.
  gitAt(repo, '2026-03-03T13:50:00', ['update-ref', 'refs/remotes/origin/XYZ-90-start', 'main']);
  writeFileSync(join(home.config, 'workspaces.json'), JSON.stringify({ workspaces: { demo: { read_checkout: repo } } }));

  const result = run(ACTIVITY, [DAY, '--json'], home.env);
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  const tickets: Array<{ key: string; signals: { commits: number } }> = JSON.parse(result.stdout).days[0].tickets;
  const commits = Object.fromEntries(tickets.filter((entry) => entry.signals.commits > 0).map((entry) => [entry.key, entry.signals.commits]));
  // One commit each: Tidy the base, Base work and the merges reach no ticket as their own.
  assert.deepEqual(commits, { 'ABC-12': 1, 'XYZ-41': 1, 'XYZ-60': 1, 'XYZ-70': 1, 'XYZ-80': 1 });
  for (const key of ['XYZ-50', 'XYZ-90']) {
    assert.ok(!tickets.some((entry) => entry.key === key), `${key}: a branch without a commit of its own claims nothing`);
  }
});

// ---------------------------------------------------------------------------------------------
// The JSON Lines files the activity reads: the sessions' records and the jobs' events.jsonl.

// A line longer than a string can be, as a hole between before and after: it takes no room on the disk.
const HOLE_BYTES = 600 * 1024 * 1024;
function writeWithHole(path: string, before: string, after: string): void {
  writeFileSync(path, before);
  truncateSync(path, Buffer.byteLength(before) + HOLE_BYTES);
  appendFileSync(path, after);
}

// The path of the one session record of a new home.
function recordPath(home: Home): string {
  const project = join(home.claude, 'projects', '-repo');
  mkdirSync(project, { recursive: true });
  return join(project, 'a.jsonl');
}

const typed = (uuid: string, content: string, fields: Record<string, unknown> = {}): string =>
  transcriptLine({ uuid, entrypoint: 'cli', ...fields, message: { role: 'user', content } });

// The signals of ABC-12 on DAY, from a run that must succeed.
function abcSignals(home: Home): unknown {
  const result = run(ACTIVITY, [DAY, '--json'], home.env);
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  return JSON.parse(result.stdout).days[0].tickets.find((entry: { key: string }) => entry.key === 'ABC-12')?.signals;
}

test('activity.mjs: a line of a session record longer than a string can be is left out, the messages before and after it count', () => {
  const home = newHome();
  writeWithHole(recordPath(home), `${typed('u1', 'Start on ABC-12')}\n`, `\n${typed('u2', 'Go on with ABC-12')}\n`);
  assert.deepEqual(abcSignals(home), { commits: 0, messages: 2, jobs: 0, reflog: 0 });
});

test('activity.mjs: a line of a job\'s events.jsonl longer than a string can be is left out, the state changes before and after it count', () => {
  const home = newHome();
  const job = join(home.state, 'jobs', 'demo', 'ABC-12');
  mkdirSync(job, { recursive: true });
  writeWithHole(
    join(job, 'events.jsonl'),
    `${JSON.stringify({ ts: at('2026-03-03T10:00:00'), state: { from: null, to: 'running' } })}\n`,
    `\n${JSON.stringify({ ts: at('2026-03-03T10:10:00'), state: { from: 'running', to: 'reviewing' } })}\n`,
  );
  assert.deepEqual(abcSignals(home), { commits: 0, messages: 0, jobs: 2, reflog: 0 });
});

test('collectWork: a character that two pieces of a record cut stays whole', async () => {
  const { collectWork, PIECE_BYTES } = await import(pathToFileURL(ACTIVITY).href);
  const home = newHome();
  const message = 'ABC-12 поправи входа';
  // collectWork runs in this process, so the day is one of its time zone: noon there.
  const timestamp = new Date(`${DAY}T12:00:00`).toISOString();
  const line = (filler: number): string => typed('u1', message, { timestamp, filler: 'x'.repeat(filler) });
  const bytesBefore = (text: string): number => Buffer.byteLength(text.slice(0, text.indexOf('п')));
  // The first of the two bytes of п is the last byte of the first piece.
  const record = line(PIECE_BYTES - 1 - bytesBefore(line(0)));
  assert.equal(bytesBefore(record), PIECE_BYTES - 1);
  writeFileSync(recordPath(home), `${record}\n`);
  const { details } = collectWork({ from: DAY, env: home.env });
  assert.deepEqual(details.days[0].tickets, [{ key: 'ABC-12', signals: [{ at: '12:00', kind: 'message', text: message }] }]);
});

test('activity.mjs: a line break as the last or the first byte of a piece ends its line', async () => {
  const { PIECE_BYTES } = await import(pathToFileURL(ACTIVITY).href);
  for (const position of [PIECE_BYTES - 1, PIECE_BYTES]) {
    const home = newHome();
    const line = (filler: number): string => typed('u1', 'Start on ABC-12', { filler: 'x'.repeat(filler) });
    const first = line(position - Buffer.byteLength(line(0)));
    assert.equal(Buffer.byteLength(first), position);
    writeFileSync(recordPath(home), `${first}\n${typed('u2', 'Go on with ABC-12')}\n`);
    assert.deepEqual(abcSignals(home), { commits: 0, messages: 2, jobs: 0, reflog: 0 }, `line break at byte ${position}`);
  }
});

test('activity.mjs: the last line of a session record counts without a line break at its end', () => {
  const home = newHome();
  writeFileSync(recordPath(home), `${typed('u1', 'Start on ABC-12')}\n${typed('u2', 'Go on with ABC-12')}`);
  assert.deepEqual(abcSignals(home), { commits: 0, messages: 2, jobs: 0, reflog: 0 });
});

test('activity.mjs: a session record that cannot be read ends the run with one line naming it', { skip: process.getuid?.() === 0 && 'root reads every file' }, () => {
  const home = newHome();
  const path = recordPath(home);
  writeFileSync(path, `${typed('u1', 'Start on ABC-12')}\n`);
  chmodSync(path, 0o000);
  const result = run(ACTIVITY, [DAY, '--json'], home.env);
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, `${path} cannot be read (EACCES).\n`);
});

// ---------------------------------------------------------------------------------------------
// propose.sh

const PROPOSAL = {
  version: 1,
  date: DAY,
  rows: [
    { issue: 'ABC-12', minutes: 300, comment: 'Fixed the login form', kind: 'task', started: '09:00' },
    { issue: 'ABC-2', minutes: 15, comment: 'Team daily', kind: 'meeting', started: '10:00', worklog_id: '10001' },
  ],
  left_out: [{ label: 'Lunch', reason: 'never logged', minutes: 30, kind: 'meeting' }],
  meetings: [{ start: '10:00', end: '10:15', title: 'Team daily', issue: 'ABC-2', status: 'logged' }, { start: '12:00', end: '12:30', title: 'Lunch' }],
  note: 'A short day.',
};

test('propose.sh: a valid answer passes through unchanged as the only stdout, fenced or not; claude gets the prompt, the day, the rules and the activity', () => {
  const home = activityHome();
  writeRules(home, RULES);
  for (const result of [JSON.stringify(PROPOSAL, null, 2), `\`\`\`json\n${JSON.stringify(PROPOSAL)}\n\`\`\``]) {
    home.answer(envelope(result));
    const out = run(PROPOSE, [DAY], home.env);
    assert.equal(out.stderr, '');
    assert.equal(out.status, 0);
    assert.equal(out.stdout, `${JSON.stringify(PROPOSAL)}\n`);
  }
  const [call] = home.calls();
  assert.ok(call !== undefined);
  assert.equal(call.cwd, home.config);
  assert.match(call.input, /^# Worklog proposal\n/);
  assert.match(call.input, /## The day\n\n2026-03-03 \(Tuesday\), time zone Asia\/Tokyo/);
  assert.ok(call.input.includes(RULES.trim()));
  assert.match(call.input, /"key": "ABC-12",\n\s+"weight": 7\.5/);
});

test('propose.sh: claude also gets what each ticket\'s signals say, every one in time order, for the comments; --json keeps its shape', () => {
  const home = activityHome();
  writeRules(home, RULES);
  home.answer(envelope(JSON.stringify(PROPOSAL)));
  assert.equal(run(PROPOSE, [DAY], home.env).status, 0);
  const input = home.calls()[0]?.input ?? '';
  const heading = '## What each ticket\'s signals say\n\n';
  assert.ok(input.includes(heading), 'the details section');
  const details = JSON.parse(input.slice(input.indexOf(heading) + heading.length));
  assert.deepEqual(details.map((entry: { key: string }) => entry.key), ['ABC-12', 'XYZ-41', 'XYZ-8', 'XYZ-40'], 'the activity\'s tickets, in its order');
  assert.deepEqual(details[0], {
    key: 'ABC-12',
    signals: [
      { at: '07:00', kind: 'message', text: 'Start on ABC-12' },
      { at: '08:30', kind: 'reflog', text: 'checkout: moving from main to ABC-12-login' },
      { at: '09:00', kind: 'commit', text: 'Fix login' },
      { at: '10:00', kind: 'job', text: 'factory job ABC-12 in demo: new → running' },
      { at: '10:10', kind: 'job', text: 'factory job ABC-12 in demo: running → reviewing' },
      { at: '13:00', kind: 'message', text: 'Please look at the login form' },
    ],
  });
  // The whole commit message, on one line.
  assert.deepEqual(details[1].signals, [
    { at: '11:00', kind: 'commit', text: 'XYZ-41: own work Body on UTF-8.' },
    { at: '11:00', kind: 'reflog', text: 'commit: XYZ-41: own work' },
  ]);
  assert.deepEqual(details[2].signals, [{ at: '14:00', kind: 'message', text: 'XYZ-8 needs UTF-8 and SHA-256' }]);
  // As many details as the activity counts signals, ticket by ticket.
  const activity = JSON.parse(run(ACTIVITY, [DAY, '--json'], home.env).stdout);
  for (const [index, entry] of activity.days[0].tickets.entries()) {
    assert.deepEqual(Object.keys(entry), ['key', 'weight', 'signals']);
    const counted = Object.values(entry.signals as Record<string, number>).reduce((sum, count) => sum + count, 0);
    assert.equal(details[index].signals.length, counted, entry.key);
  }
});

test('brief: a signal\'s text on one line, cut past 300 characters with a mark saying how much', async () => {
  const { brief, MAX_DETAIL } = await import(pathToFileURL(ACTIVITY).href);
  assert.equal(MAX_DETAIL, 300);
  assert.equal(brief('  Fix\n\tthe  login\r\n'), 'Fix the login');
  const exact = 'é'.repeat(300);
  assert.equal(brief(exact), exact);
  assert.equal(brief(`${'a'.repeat(300)}bcd`), `${'a'.repeat(300)}… (3 more characters cut)`);
  // Characters, not UTF-16 units: an emoji is never split.
  assert.equal(brief(`${'😀'.repeat(301)}`), `${'😀'.repeat(300)}… (1 more character cut)`);
});

test('propose.sh: a long typed message reaches claude cut with its mark', () => {
  const home = activityHome();
  writeRules(home, RULES);
  writeFileSync(join(home.claude, 'projects', '-repo', 'c.jsonl'), transcriptLine({ uuid: 'long', entrypoint: 'cli', message: { role: 'user', content: `XYZ-9 ${'x'.repeat(400)}` } }));
  home.answer(envelope(JSON.stringify(PROPOSAL)));
  assert.equal(run(PROPOSE, [DAY], home.env).status, 0);
  const input = home.calls()[0]?.input ?? '';
  assert.ok(input.includes(`"text": "XYZ-9 ${'x'.repeat(294)}… (106 more characters cut)"`));
});

test('propose.sh: invalid answers exit non-zero with one plain stderr line and no stdout', () => {
  const home = newHome();
  writeRules(home, RULES);
  const cases: Array<[string, RegExp, Record<string, string>?]> = [
    [envelope('Here is your proposal: {}'), /^The model's answer is not valid JSON \(.+\); run again, and if it repeats, check scripts\/worklog\/prompts\/propose\.md\.$/],
    [envelope(JSON.stringify({ ...PROPOSAL, extra: 1 })), /^The model's answer is not a valid proposal: the proposal has the unknown key "extra"; run again/],
    [envelope(JSON.stringify({ ...PROPOSAL, date: '2026-03-04' })), /the proposal\.date must be 2026-03-03, the day asked for/],
    [envelope(JSON.stringify({ ...PROPOSAL, version: 2 })), /the proposal\.version must be the number 1/],
    [envelope(JSON.stringify({ ...PROPOSAL, rows: [{ ...PROPOSAL.rows[0], minutes: 721 }] })), /the proposal\.rows\[0\]\.minutes must be an integer from 1 to 720/],
    [envelope(JSON.stringify({ ...PROPOSAL, rows: [{ ...PROPOSAL.rows[0], issue: 'abc-1' }] })), /the proposal\.rows\[0\]\.issue must be an issue key/],
    [envelope(JSON.stringify({ ...PROPOSAL, rows: [{ ...PROPOSAL.rows[0], started: '9:00' }] })), /the proposal\.rows\[0\]\.started must be a local time HH:MM/],
    [envelope(JSON.stringify({ ...PROPOSAL, rows: [{ ...PROPOSAL.rows[0], visibility: 'x' }] })), /the proposal\.rows\[0\] has the unknown key "visibility"/],
    [envelope(JSON.stringify({ ...PROPOSAL, rows: [{ ...PROPOSAL.rows[1], worklog_id: 10001 }] })), /the proposal\.rows\[0\]\.worklog_id must be a string;/],
    [envelope(JSON.stringify({ ...PROPOSAL, left_out: [{ label: 'x' }] })), /the proposal\.left_out\[0\]\.reason is missing/],
    [envelope(JSON.stringify({ ...PROPOSAL, meetings: [{ start: '10:00', end: '10:15', title: 'x', status: 'maybe' }] })), /the proposal\.meetings\[0\]\.status must be one of logged, declined, not_logged/],
    [envelope(JSON.stringify({ ...PROPOSAL, note: 'x'.repeat(2001) })), /the proposal\.note must be a string of up to 2000 characters/],
    [envelope(JSON.stringify({ version: 1, date: DAY, rows: [] })), /the proposal\.left_out is missing/],
    ['not an envelope', /^claude -p did not print a JSON result; update Claude Code/],
    [envelope('Credit balance is too low', { is_error: true }), /^claude -p ended without an answer \(success\): Credit balance is too low; run again, or check that claude runs and is signed in\.$/],
    [envelope('', { subtype: 'error_max_turns' }), /^claude -p ended without an answer \(error_max_turns\)/],
    ['', /^claude -p failed \(exit 3\): Not logged in; check that claude runs and is signed in\.$/, { FAKE_CLAUDE_EXIT: '3', FAKE_CLAUDE_STDERR: 'Not logged in\nmore\n' }],
  ];
  for (const [answer, message, extra] of cases) {
    home.answer(answer);
    const out = run(PROPOSE, [DAY], { ...home.env, ...extra });
    assert.equal(out.status, 1, answer);
    assert.equal(out.stdout, '', answer);
    assert.match(out.stderr, /^[^\n]+\n$/, answer);
    assert.match(out.stderr.trim(), message);
  }
});

test('propose.sh: worklog_id is any string, the empty one included, as the contract says', () => {
  const home = newHome();
  writeRules(home, RULES);
  const proposal = { ...PROPOSAL, rows: [{ ...PROPOSAL.rows[1], worklog_id: '' }] };
  home.answer(envelope(JSON.stringify(proposal)));
  const out = run(PROPOSE, [DAY], home.env);
  assert.equal(out.stderr, '');
  assert.equal(out.status, 0);
  assert.equal(out.stdout, `${JSON.stringify(proposal)}\n`);
});

test('propose.sh: the Atlassian server and the calendar\'s server must be connected, checked in that order, before any answer is used', () => {
  const home = newHome();
  writeRules(home, RULES);
  const answer = JSON.stringify(PROPOSAL);
  const calendar = { name: 'claude.ai Google Calendar', status: 'connected' };
  const cases: Array<[string, string]> = [
    [stream([{ name: 'atlassian', status: 'needs-auth' }, calendar], answer), notConnected('atlassian', 'needs-auth')],
    [stream([{ name: 'atlassian', status: 'connected' }], answer), notConnected('claude_ai_Google_Calendar', 'missing')],
    [stream([{ name: 'atlassian', status: 'failed' }, { name: 'claude.ai Google Calendar', status: 'needs-auth' }], answer), notConnected('atlassian', 'failed')],
    [`${resultLine(answer)}\n`, notConnected('atlassian', 'missing')],
    // The server check comes before the result's own checks.
    [stream([{ name: 'atlassian', status: 'pending' }, calendar], 'Credit balance is too low', { is_error: true }), notConnected('atlassian', 'pending')],
  ];
  for (const [stdout, line] of cases) {
    home.answer(stdout);
    const out = run(PROPOSE, [DAY], home.env);
    assert.equal(out.status, 1, stdout);
    assert.equal(out.stdout, '', stdout);
    assert.equal(out.stderr, line, stdout);
  }
});

test('propose.sh: lines of the stream that are not JSON are skipped; the answer is the last result event', () => {
  const home = newHome();
  writeRules(home, RULES);
  home.answer([
    initLine(DEFAULT_SERVERS),
    'not json {',
    JSON.stringify({ type: 'assistant', message: { content: [] } }),
    '',
    resultLine('{}', { is_error: true }),
    resultLine(JSON.stringify(PROPOSAL)),
  ].join('\n'));
  const out = run(PROPOSE, [DAY], home.env);
  assert.equal(out.stderr, '');
  assert.equal(out.status, 0);
  assert.equal(out.stdout, `${JSON.stringify(PROPOSAL)}\n`);
});

test('learn.sh: an Atlassian server that is not connected ends the run with its line', () => {
  const home = newHome();
  writeRules(home, RULES);
  home.answer(stream([{ name: 'atlassian', status: 'needs-auth' }, ...DEFAULT_SERVERS.slice(1)], JSON.stringify({ rules_markdown: '# Worklog rules\n', evidence: [] })));
  const out = run(LEARN, [], home.env);
  assert.equal(out.status, 1);
  assert.equal(out.stdout, '');
  assert.equal(out.stderr, notConnected('atlassian', 'needs-auth'));
});

test('propose.sh: a missing rules file and a missing claude each have their own message', () => {
  const home = newHome();
  home.answer(envelope(JSON.stringify(PROPOSAL)));
  const noRules = run(PROPOSE, [DAY], home.env);
  assert.equal(noRules.status, 1);
  assert.equal(noRules.stdout, '');
  assert.equal(noRules.stderr, `No rules file: copy scripts/worklog/worklog-rules.example.md to ${join(home.config, 'worklog-rules.md')}, or use Learn my rules.\n`);
  assert.deepEqual(home.calls(), []);

  const noClaude = newHome({ claude: false });
  writeRules(noClaude, RULES);
  const out = run(PROPOSE, [DAY], noClaude.env);
  assert.equal(out.status, 1);
  assert.equal(out.stdout, '');
  assert.equal(out.stderr, 'Claude Code (claude) is not on PATH: install it, sign in once with claude, then run again.\n');
});

test('propose.sh: a SIGTERM is passed on to claude, and the script ends after it with one line', async () => {
  const home = newHome();
  writeRules(home, RULES);
  const hold = join(home.dir, 'hold');
  const child = spawn(PROPOSE, [DAY], { env: { ...home.env, FAKE_CLAUDE_HOLD: hold }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const ended = new Promise<number | null>((resolveEnd) => child.on('close', (code) => resolveEnd(code)));
  const deadline = Date.now() + 30_000;
  while (!existsSync(hold) || readFileSync(hold, 'utf8') === '') {
    assert.ok(Date.now() < deadline, 'the fake claude did not start');
    await sleep(20);
  }
  const claudePid = Number(readFileSync(hold, 'utf8'));
  child.kill('SIGTERM');
  assert.equal(await ended, 1);
  assert.equal(stdout, '');
  assert.equal(stderr, 'Stopped by SIGTERM while claude -p was running.\n');
  assert.equal(readFileSync(`${hold}.signal`, 'utf8'), 'SIGTERM');
  assert.throws(() => process.kill(claudePid, 0), /ESRCH/, 'claude has ended');
});

test('propose.sh: the date is the only argument and is validated before anything runs', () => {
  const home = newHome();
  writeRules(home, RULES);
  home.answer(envelope(JSON.stringify(PROPOSAL)));
  for (const args of [[], [DAY, DAY], ['2026-02-29'], ['2026-3-3'], ['yesterday'], ['--weeks', '2'], [`${DAY}\n`]]) {
    const out = run(PROPOSE, args, home.env);
    assert.equal(out.status, 2, JSON.stringify(args));
    assert.equal(out.stdout, '');
    assert.equal(out.stderr, 'Usage: propose.sh <YYYY-MM-DD>: give the one day to propose, such as 2026-03-02.\n');
  }
  assert.deepEqual(home.calls(), []);
});

test('propose.sh and learn.sh: claude runs with no settings source, dontAsk, the exact allow list and the full deny list', () => {
  const home = newHome();
  home.answer(envelope(JSON.stringify(PROPOSAL)));
  writeRules(home, RULES);
  assert.equal(run(PROPOSE, [DAY], home.env).status, 0);
  // Other server names: the session reaches them only as claude.ai connectors, so no --mcp-config.
  const customServers = [{ name: 'corp-jira_2', status: 'connected' }, { name: 'work_cal', status: 'connected' }];
  writeRules(home, '---\natlassian_server: corp-jira_2\ncalendar_tool: mcp__work_cal__list_events\n---\n# Rules\n');
  home.answer(stream(customServers, JSON.stringify(PROPOSAL)));
  assert.equal(run(PROPOSE, [DAY], home.env).status, 0);
  home.answer(stream(customServers, JSON.stringify({ rules_markdown: '# Worklog rules\n', evidence: [] })));
  assert.equal(run(LEARN, [], home.env).status, 0);
  writeRules(home, RULES);
  home.answer(envelope(JSON.stringify({ rules_markdown: '# Worklog rules\n', evidence: [] })));
  assert.equal(run(LEARN, [], home.env).status, 0);
  // A calendar tool off the old closed list, accepted by its name: passed as it is, deny list unchanged.
  writeRules(home, '---\ncalendar_tool: mcp__m365__outlook_calendar_search\n---\n# Rules\n');
  home.answer(stream([{ name: 'atlassian', status: 'connected' }, { name: 'm365', status: 'connected' }], JSON.stringify(PROPOSAL)));
  const m365 = run(PROPOSE, [DAY], home.env);
  assert.equal(m365.status, 0, m365.stderr);
  assert.notEqual(m365.stdout, '');
  const outlook = claudeArgv(DEFAULT_ALLOW.replace('mcp__claude_ai_Google_Calendar__list_events', 'mcp__m365__outlook_calendar_search'), DEFAULT_DENY);
  const custom = claudeArgv(
    'mcp__work_cal__list_events,mcp__corp-jira_2__searchJiraIssuesUsingJql,mcp__corp-jira_2__executeRead,Read,Grep,Glob',
    'Bash,Write,Edit,NotebookEdit,WebFetch,WebSearch,Task,mcp__corp-jira_2__executeWrite,mcp__corp-jira_2__executeDestructive',
    false,
  );
  const defaults = claudeArgv(DEFAULT_ALLOW, DEFAULT_DENY);
  assert.deepEqual(home.calls().map((call) => call.argv), [defaults, custom, custom, defaults, outlook]);
});

test('propose.sh, learn.sh and activity.mjs: an unknown front matter key or an invalid value exits non-zero naming the key', () => {
  const home = newHome();
  home.answer(envelope(JSON.stringify(PROPOSAL)));
  const cases: Array<[string, RegExp]> = [
    ['colour: blue', /^worklog-rules\.md: unknown front matter key "colour"; the keys are atlassian_server, calendar_tool and projects\.$/],
    ['atlassian_server: my server', /^worklog-rules\.md: front matter atlassian_server must be/],
    ['calendar_tool: list_events', /^worklog-rules\.md: front matter calendar_tool must be .*mcp__<server>__<tool>/],
    ['calendar_tool: mcp__other__executeWrite', /^worklog-rules\.md: front matter calendar_tool must be a tool that only reads: after mcp__<server>__ a word such as list, search, get or read, and no write word such as create, update, delete or respond; got mcp__other__executeWrite\.$/],
    ['calendar_tool: mcp__atlassian__getJiraIssue', /^worklog-rules\.md: front matter calendar_tool must be a tool of the calendar's server, not of atlassian_server \(atlassian\); got mcp__atlassian__getJiraIssue\.$/],
    ['projects: ABC', /^worklog-rules\.md: front matter projects must be a list of Jira project prefixes such as \[ABC, XYZ\]/],
    ['projects: [ABC, xyz]', /front matter projects must be/],
    ['projects: []', /front matter projects must be/],
    ['projects: [ABC]\nprojects: [XYZ]', /the front matter names projects twice/],
    ['just text', /front matter line 2 is not "key: value"/],
  ];
  for (const [front, message] of cases) {
    writeRules(home, `---\n${front}\n---\n# Rules\n`);
    for (const [command, args] of [[PROPOSE, [DAY]], [LEARN, []], [ACTIVITY, [DAY]]] as const) {
      const out = run(command, [...args], home.env);
      assert.equal(out.status, 1, `${command} ${front}`);
      assert.equal(out.stdout, '');
      assert.match(out.stderr, /^[^\n]+\n$/);
      assert.match(out.stderr.trim(), message);
    }
  }
  writeRules(home, '---\nprojects: [ABC]\n# Rules\n');
  assert.match(run(PROPOSE, [DAY], home.env).stderr, /^worklog-rules\.md: the front matter has no closing --- line/);
  assert.deepEqual(home.calls(), []);
});

test('parseRules: calendar_tool is allowed when its name has a read word and no write word, on any server', async () => {
  const { parseRules } = await import(pathToFileURL(ACTIVITY).href);
  const rules = (front: string): string => `---\n${front}\n---\n`;
  // The tools of the former closed list, on two servers, then other read tools.
  const before = [
    'list_events', 'search_events', 'get_event', 'list_calendars',
    'listEvents', 'searchEvents', 'getEvent', 'listCalendars',
    'list_gcal_events', 'fetch_gcal_event', 'list_gcal_calendars',
    'gcal_list_events', 'gcal_get_event', 'gcal_list_calendars',
  ];
  for (const name of before) {
    for (const tool of [`mcp__claude_ai_Google_Calendar__${name}`, `mcp__my-cal__${name}`]) {
      assert.equal(parseRules(rules(`calendar_tool: ${tool}`)).calendar_tool, tool);
    }
  }
  for (const tool of ['mcp__m365__outlook_calendar_search', 'mcp__cal__List_Events', 'mcp__cal__searchCalendarEvents', 'mcp__cal__list_events2']) {
    assert.equal(parseRules(rules(`calendar_tool: ${tool}`)).calendar_tool, tool);
  }
  // A write word, no read word, a tool that does two things, or a write word hidden by case or digits: refused.
  for (const tool of [
    'mcp__other__executeWrite', 'mcp__atlassian__executeRead', 'mcp__atlassian__executeDestructive', 'mcp__cal__create_event',
    'mcp__cal__events', 'mcp__cal__search_and_delete_events', 'mcp__cal__list_and_purge_events', 'mcp__cal__listAndUpdate',
    'mcp__cal__quickAdd', 'mcp__cal__get_or_respond', 'mcp__cal__getEventAndSendInvite',
    'mcp__cal__getEvents_delete2', 'mcp__cal__getDELETEEvent', 'mcp__cal__listEventsAndUpdate', 'mcp__cal__get2delete',
  ]) {
    assert.throws(
      () => parseRules(rules(`calendar_tool: ${tool}`)),
      (error: Error) => error.message === `worklog-rules.md: front matter calendar_tool must be a tool that only reads: after mcp__<server>__ a word such as list, search, get or read, and no write word such as create, update, delete or respond; got ${tool}.`,
      tool,
    );
  }
  // A tool of the Atlassian server, by the default atlassian_server or by the rules' own.
  const atlassian = (server: string, tool: string): string =>
    `worklog-rules.md: front matter calendar_tool must be a tool of the calendar's server, not of atlassian_server (${server}); got ${tool}.`;
  assert.throws(() => parseRules(rules('calendar_tool: mcp__atlassian__getJiraIssue')), (error: Error) => error.message === atlassian('atlassian', 'mcp__atlassian__getJiraIssue'));
  assert.throws(() => parseRules(rules('atlassian_server: jira2\ncalendar_tool: mcp__jira2__getEvents')), (error: Error) => error.message === atlassian('jira2', 'mcp__jira2__getEvents'));
  assert.throws(() => parseRules(rules('calendar_tool: mcp__jira2__getEvents\natlassian_server: jira2')), (error: Error) => error.message === atlassian('jira2', 'mcp__jira2__getEvents'));
  assert.throws(() => parseRules(rules('atlassian_server: claude_ai_Google_Calendar')), (error: Error) => error.message === atlassian('claude_ai_Google_Calendar', 'mcp__claude_ai_Google_Calendar__list_events'));
});

// ---------------------------------------------------------------------------------------------
// learn.sh

const localDay = (text: string): number => Date.UTC(Number(text.slice(0, 4)), Number(text.slice(5, 7)) - 1, Number(text.slice(8, 10)));

test('learn.sh: --weeks passes through, the answer\'s shape is validated, and the draft\'s front matter too', () => {
  const home = newHome();
  writeRules(home, RULES);
  const draft = { rules_markdown: '---\nprojects: [ABC]\n---\n# Worklog rules\n\n- Team daily goes to ABC-2, 15m.\n', evidence: [{ rule: 'Team daily → ABC-2, 15m', support: 'in 18 of 20 weeks' }] };
  home.answer(envelope(JSON.stringify(draft)));
  // Any number of weeks: 53 and 600 (back to 2015) as well as the default.
  for (const [args, weeks] of [[['--weeks', '3'], 3], [['--weeks', '53'], 53], [['--weeks', '600'], 600], [[], 8]] as const) {
    const out = run(LEARN, [...args], home.env);
    assert.equal(out.stderr, '');
    assert.equal(out.status, 0);
    assert.equal(out.stdout, `${JSON.stringify(draft)}\n`);
    const input = home.calls().at(-1)?.input ?? '';
    const period = new RegExp(`## The period\\n\\n${weeks} weeks: (\\d{4}-\\d{2}-\\d{2}) to (\\d{4}-\\d{2}-\\d{2}), both included`).exec(input);
    assert.ok(period !== null, input.slice(0, 400));
    assert.equal((localDay(period[2] ?? '') - localDay(period[1] ?? '')) / 86_400_000, 7 * weeks - 1);
    assert.match(input, /^# Learning the worklog rules\n/);
    assert.ok(input.includes('## The current rules file\n\n# Worklog rules\n\n- A working day is 8h.'));
    assert.ok(input.includes('## The template (worklog-rules.example.md)\n\n---\natlassian_server: atlassian'));
    assert.match(input, /"from":"\d{4}-\d{2}-\d{2}","to":"\d{4}-\d{2}-\d{2}"/);
  }
  const invalid: Array<[unknown, RegExp]> = [
    [{ rules_markdown: '# Rules' }, /the answer\.evidence is missing/],
    [{ ...draft, extra: true }, /the answer has the unknown key "extra"/],
    [{ ...draft, rules_markdown: '' }, /the answer\.rules_markdown must be a non-empty string/],
    [{ ...draft, evidence: [{ rule: 'x' }] }, /the answer\.evidence\[0\]\.support is missing/],
    [{ ...draft, rules_markdown: '---\nhours: 8\n---\n' }, /the draft rules: unknown front matter key "hours"/],
  ];
  for (const [answer, message] of invalid) {
    home.answer(envelope(JSON.stringify(answer)));
    const out = run(LEARN, [], home.env);
    assert.equal(out.status, 1);
    assert.equal(out.stdout, '');
    assert.match(out.stderr, /^The model's answer is not a valid draft: .+; run again, and if it repeats, check scripts\/worklog\/prompts\/learn\.md\.\n$/);
    assert.match(out.stderr, message);
  }
  const calls = home.calls().length;
  for (const args of [['--weeks'], ['--weeks', '0'], ['--weeks', '-1'], ['--weeks', '1.5'], ['--weeks', '99999999999999999999'], ['--weeks', 'x'], ['--days', '3'], ['3']]) {
    const out = run(LEARN, args, home.env);
    assert.equal(out.status, 2, args.join(' '));
    assert.equal(out.stdout, '');
    assert.equal(out.stderr, 'Usage: learn.sh [--weeks N]: N is the number of past weeks to learn from, a whole number from 1 up (default 8).\n');
  }
  // Weeks reaching back before 0000-01-01 cannot be written as dates: refused, not cut.
  const far = run(LEARN, ['--weeks', '200000'], home.env);
  assert.equal(far.status, 1);
  assert.equal(far.stdout, '');
  assert.equal(far.stderr, 'learn.sh: 200000 weeks reach back before 0000-01-01, the earliest day a date can be written as YYYY-MM-DD; give fewer weeks.\n');
  assert.equal(home.calls().length, calls, 'claude never ran for a refused --weeks');
});

test('learn.sh: without a rules file it runs with the default connectors and says there is no current file', () => {
  const home = newHome();
  home.answer(envelope(JSON.stringify({ rules_markdown: '# Worklog rules\n', evidence: [] })));
  const out = run(LEARN, ['--weeks', '1'], home.env);
  assert.equal(out.status, 0);
  const [call] = home.calls();
  assert.deepEqual(call?.argv, claudeArgv(DEFAULT_ALLOW, DEFAULT_DENY));
  assert.ok(call?.input.includes('## The current rules file\n\n(none)\n'));
  // Rules need the counts, not what each signal says: weeks of it would not fit the session.
  assert.ok(!call?.input.includes('## What each ticket\'s signals say'));
});

test('learn.sh: before the config dir exists it runs claude in the scripts\' dir and creates nothing', () => {
  const home = newHome();
  const config = join(home.dir, 'fresh', 'software-factory');
  home.answer(envelope(JSON.stringify({ rules_markdown: '# Worklog rules\n', evidence: [] })));
  const out = run(LEARN, [], { ...home.env, SF_CONFIG_DIR: config });
  assert.equal(out.stderr, '');
  assert.equal(out.status, 0);
  assert.equal(home.calls()[0]?.cwd, realpathSync(SCRIPTS));
  assert.equal(existsSync(join(home.dir, 'fresh')), false);
});

test('runClaude: a missing working dir has its own message, not the one of a missing claude', async () => {
  const home = newHome();
  const { runClaude } = await import(pathToFileURL(ACTIVITY).href);
  const missing = join(home.dir, 'missing');
  await assert.rejects(runClaude([], '', missing), {
    message: `claude cannot start: its working directory ${missing} does not exist or is not a directory; run again.`,
  });
  await assert.rejects(runClaude([], '', join(home.log, 'sub')), /its working directory .* does not exist or is not a directory/);
  assert.deepEqual(home.calls(), []);
});

// ---------------------------------------------------------------------------------------------
// The files

test('propose.sh, learn.sh and activity.mjs start with a shebang and are executable (mode 100755 in git once tracked)', () => {
  for (const [path, shebang] of [[PROPOSE, '#!/usr/bin/env bash\n'], [LEARN, '#!/usr/bin/env bash\n'], [ACTIVITY, '#!/usr/bin/env node\n']] as const) {
    assert.ok(readFileSync(path, 'utf8').startsWith(shebang), path);
    assert.equal(statSync(path).mode & 0o111, 0o111, `${path} is executable`);
    const staged = execFileSync('git', ['-C', ROOT, 'ls-files', '-s', '--', path], { encoding: 'utf8' });
    if (staged !== '') {
      assert.match(staged, /^100755 /, path);
    }
  }
});

// ---------------------------------------------------------------------------------------------
// The hook

const python = spawnSync('python3', ['--version'], { encoding: 'utf8' });
const noPython = python.error !== undefined || python.status !== 0 ? 'python3 is not available: the hook template is not tested here' : false;

function hook(call: unknown): { status: number | null; stdout: string; stderr: string } {
  return run('python3', [HOOK], { PATH: process.env.PATH }, typeof call === 'string' ? call : JSON.stringify(call));
}

const worklogCall = (toolInput: Record<string, unknown>, tool = 'mcp__atlassian__executeWrite') => ({
  session_id: 's', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: toolInput,
});
const add = (inputs: Record<string, unknown>, top: Record<string, unknown> = {}) =>
  worklogCall({ name: 'addOrEditJiraIssueWorklog', inputs: { issueIdOrKey: 'ABC-12', timeSpent: '1h 30m', ...inputs }, ...top });

function assertDenied(call: unknown, reason: RegExp): void {
  const out = hook(call);
  assert.equal(out.status, 0, JSON.stringify(call));
  const answer = JSON.parse(out.stdout);
  assert.equal(answer.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(answer.hookSpecificOutput.permissionDecision, 'deny', JSON.stringify(call));
  assert.match(answer.hookSpecificOutput.permissionDecisionReason, reason);
}

function assertSilent(call: unknown): void {
  const out = hook(call);
  assert.deepEqual(out, { status: 0, stdout: '', stderr: '' }, JSON.stringify(call));
}

test('jira-worklog-hook.py: a valid add passes with no output; cloudId at the top level or in inputs; another top-level key is denied', { skip: noPython }, () => {
  assertSilent(add({ cloudId: 'example.atlassian.net', started: '2026-03-03T09:00:00.000+0900', comment: 'Fixed the login form' }));
  assertSilent(add({}, { cloudId: '0a1b2c3d-1111-2222-3333-444455556666' }));
  assertSilent(add({ cloudId: 'example.atlassian.net' }, { cloudId: 'example.atlassian.net' }));
  assertSilent(add({}, {}));
  assertSilent(add({}, { cloudId: 'x' }));
  assertDenied(add({}, { visibility: { type: 'group' } }), /keys visibility not allowed in a worklog call/);
  assertDenied(add({}, { cloudId: 'x', extra: 1 }), /keys extra not allowed/);
  assertSilent(worklogCall({ name: 'addOrEditJiraIssueWorklog', inputs: { issueIdOrKey: '10042', timeSpent: '45m' } }, 'mcp__claude_ai_Atlassian__executeWrite'));
});

test('jira-worklog-hook.py: timeSpent is <H>h, <M>m or <H>h <M>m, 1 to 720 minutes', { skip: noPython }, () => {
  for (const valid of ['1h', '45m', '1h 30m', '12h', '11h 59m', '1m', '59m']) {
    assertSilent(add({ timeSpent: valid }));
  }
  for (const invalid of ['0m', '1h30m', '90m', '0.5h', '01h', '12h 30m', '13h', '0h', '1h 0m', '1h  30m', ' 1h', '1h\n', '', '60m', '1d']) {
    assertDenied(add({ timeSpent: invalid }), /timeSpent must be/);
  }
  assertDenied(add({ timeSpent: 90 }), /timeSpent must be/);
  const missing = add({});
  delete (missing.tool_input.inputs as Record<string, unknown>).timeSpent;
  assertDenied(missing, /timeSpent is missing/);
});

test('jira-worklog-hook.py: adds with visibility, an unknown input or an invalid input are denied; a valid update passes; deletes and other worklog operations are denied', { skip: noPython }, () => {
  assertDenied(add({ visibility: { type: 'role', value: 'Developers' } }), /inputs visibility not allowed/);
  assertDenied(add({ adjustEstimate: 'auto' }), /inputs adjustEstimate not allowed/);
  assertDenied(add({ issueIdOrKey: 'not a key' }), /issueIdOrKey must be/);
  assertDenied(add({ started: 'tomorrow' }), /started must be/);
  for (const valid of ['2026-03-03T09:00', '2024-02-29T23:59:59.999-12:00', '2026-03-03T09:00:00.000+0900', '2026-03-03T09:00Z', '2026-03-03T09:00+14:00', '2026-03-03T09:00-1400']) {
    assertSilent(add({ started: valid }));
  }
  for (const invalid of ['2026-99-99T99:99', '2026-02-30T09:00', '2025-02-29T09:00', '2026-03-03T24:00', '2026-03-03T09:60', '2026-03-03T09:00:60', '0000-01-01T09:00', '2026-03-03T09:00+1500', '2026-03-03T09:00+14:01', '2026-03-03T09:00+0160', '2026-03-03', null, 1]) {
    assertDenied(add({ started: invalid }), /started must be a real date and time/);
  }
  assertDenied(add({ cloudId: null }), /cloudId must be/);
  assertDenied(add({}, { cloudId: null }), /cloudId must be/);
  assertDenied(add({}, { cloudId: '' }), /cloudId must be/);
  assertDenied(add({ comment: 'x'.repeat(501) }), /comment must be/);
  assertDenied(add({ comment: { type: 'doc' } }), /comment must be/);
  assertDenied(add({ cloudId: 'a b' }), /cloudId must be/);
  assertDenied(worklogCall({ name: 'addOrEditJiraIssueWorklog' }), /inputs must be an object/);
  assertSilent(add({ worklogId: '10001' }));
  assertDenied(worklogCall({ name: 'deleteJiraIssueWorklog', inputs: { issueIdOrKey: 'ABC-12', worklogId: '10001' } }, 'mcp__atlassian__executeDestructive'), /deleteJiraIssueWorklog is not allowed/);
  assertDenied(worklogCall({ name: 'updateWorklogProperty', inputs: {} }), /updateWorklogProperty is not allowed/);
  assertDenied(worklogCall({ inputs: {} }), /tool_input\.name is missing/);
  const unreadable = hook('not json');
  assert.equal(unreadable.status, 2);
  assert.equal(unreadable.stdout, '');
  assert.match(unreadable.stderr, /^jira-worklog-hook: the hook input is not JSON/);
});

test('jira-worklog-hook.py: an update with a worklogId of digits and valid inputs passes; another worklogId, started, an invalid timeSpent (0h too) or an unknown input is denied', { skip: noPython }, () => {
  const update = (inputs: Record<string, unknown>, top: Record<string, unknown> = {}) => add({ worklogId: '10001', comment: 'review', ...inputs }, top);
  assertSilent(update({}, { cloudId: 'example.atlassian.net' }));
  assertSilent(update({ cloudId: 'example.atlassian.net', worklogId: '1', comment: '' }));
  assertSilent(update({ worklogId: '9'.repeat(20), timeSpent: '12h' }));
  for (const invalid of ['', 'wl-1', '1'.repeat(21), ' 1', '1\n', '١٢', 10001, null]) {
    assertDenied(update({ worklogId: invalid }), /worklogId must be a string of 1 to 20 digits/);
  }
  assertDenied(update({ started: '2026-03-03T09:00:00.000+0100' }), /changing a worklog's start \(started with a worklogId\) is not allowed/);
  for (const invalid of ['0h', '0m', '13h', '90m', '']) {
    assertDenied(update({ timeSpent: invalid }), /timeSpent must be/);
  }
  assertDenied(update({ adjustEstimate: 'auto' }), /inputs adjustEstimate not allowed; an update takes only/);
  assertDenied(update({ visibility: { type: 'group' } }), /inputs visibility not allowed/);
  assertDenied(update({ cloudId: null }), /cloudId must be/);
  assertDenied(update({ issueIdOrKey: 'not a key' }), /issueIdOrKey must be/);
  assertDenied(update({ comment: 'x'.repeat(501) }), /comment must be/);
  assertDenied(update({}, { notify: false }), /keys notify not allowed in a worklog call/);
});

test('jira-worklog-hook.py: a delete (an edit to 0h with issueIdOrKey and a worklogId of digits, cloudId at the top level or in inputs) passes; 0h without a worklogId, with comment, started or another input, and 0m or 0h 0m with a worklogId are denied', { skip: noPython }, () => {
  const remove = (inputs: Record<string, unknown>, top: Record<string, unknown> = {}) =>
    worklogCall({ name: 'addOrEditJiraIssueWorklog', inputs: { issueIdOrKey: 'ABC-12', worklogId: '10001', timeSpent: '0h', ...inputs }, ...top });
  assertSilent(remove({}, { cloudId: 'example.atlassian.net' }));
  assertSilent(remove({ cloudId: 'example.atlassian.net' }));
  assertSilent(remove({ issueIdOrKey: '10042', worklogId: '9'.repeat(20) }));
  // Without a worklogId, 0h is an add's invalid timeSpent.
  assertDenied(add({ timeSpent: '0h' }, { cloudId: 'example.atlassian.net' }), /timeSpent must be/);
  // With any other input, the update's reasons.
  assertDenied(remove({ comment: '' }), /timeSpent must be/);
  assertDenied(remove({ comment: 'gone' }), /timeSpent must be/);
  assertDenied(remove({ started: '2026-03-03T09:00:00.000+0100' }), /changing a worklog's start \(started with a worklogId\) is not allowed/);
  assertDenied(remove({ adjustEstimate: 'auto' }), /inputs adjustEstimate not allowed; an update takes only/);
  for (const invalid of ['0m', '0h 0m', '0', 0]) {
    assertDenied(remove({ timeSpent: invalid }), /timeSpent must be/);
  }
  // The delete's own values: today's reasons.
  for (const invalid of ['', 'wl-1', '1'.repeat(21), '1\n', 10001, null]) {
    assertDenied(remove({ worklogId: invalid }), /worklogId must be a string of 1 to 20 digits/);
  }
  assertDenied(remove({ issueIdOrKey: 'not a key' }), /issueIdOrKey must be/);
  const noIssue = remove({});
  delete (noIssue.tool_input.inputs as Record<string, unknown>).issueIdOrKey;
  assertDenied(noIssue, /issueIdOrKey must be/);
  assertDenied(remove({ cloudId: null }), /cloudId must be/);
  assertDenied(remove({}, { cloudId: '' }), /cloudId must be/);
  assertDenied(remove({}, { notify: false }), /keys notify not allowed in a worklog call/);
  assertDenied(worklogCall({ name: 'deleteJiraIssueWorklog', inputs: { issueIdOrKey: 'ABC-12', worklogId: '10001', timeSpent: '0h' } }, 'mcp__atlassian__executeDestructive'), /deleteJiraIssueWorklog is not allowed/);
  // The forms are checked the same under either execute tool (the guide says so): the tool alone decides nothing.
  const destructive = (call: ReturnType<typeof remove>) => ({ ...call, tool_name: 'mcp__atlassian__executeDestructive' });
  assertSilent(destructive(remove({}, { cloudId: 'example.atlassian.net' })));
  assertDenied(destructive(remove({ comment: 'gone' })), /timeSpent must be/);
});

test('jira-worklog-hook.py: other calls pass through with no output', { skip: noPython }, () => {
  assertSilent(worklogCall({ name: 'createJiraIssue', inputs: { projectKey: 'ABC', summary: 'x', visibility: 'any' }, extra: 1 }));
  assertSilent(worklogCall({ name: 'deleteJiraIssue', inputs: { issueIdOrKey: 'ABC-12' } }, 'mcp__atlassian__executeDestructive'));
  assertSilent(worklogCall({ query: 'worklog' }, 'mcp__atlassian__discover'));
  assertSilent(worklogCall({ name: 'getJiraIssueWorklogs', inputs: {} }, 'mcp__atlassian__executeRead'));
  assertSilent(worklogCall({ jql: 'worklogAuthor = currentUser()' }, 'mcp__atlassian__searchJiraIssuesUsingJql'));
  assertSilent(worklogCall({ name: 'addOrEditJiraIssueWorklog', inputs: {} }, 'mcp__github__executeWrite'));
  assertSilent({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } });
});

// ---------------------------------------------------------------------------------------------
// The repository scan

function scanned(): string[] {
  const files = readdirSync(SCRIPTS, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  return [...files, join(ROOT, 'docs', 'guide', 'worklog.md')].sort();
}

test('scripts/worklog and the guide hold no personal path and no ticket key outside ABC and XYZ', () => {
  const stop = new Set(['UTF', 'SHA', 'ISO', 'RFC', 'CVE', 'GHSA', 'TLS', 'HTTP', 'ES', 'ECMA']);
  const files = scanned();
  assert.ok(files.length >= 8, files.join(', '));
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const [path] of text.matchAll(/\/(?:home|Users)\/[^/\s'"`]+\//g)) {
      assert.equal(path, '/home/user/', `${file}: ${path}`);
    }
    for (const [key] of text.matchAll(/\b[A-Z][A-Z0-9_]{1,19}-\d+\b/g)) {
      const prefix = key.slice(0, key.lastIndexOf('-'));
      assert.ok(stop.has(prefix) || prefix === 'ABC' || prefix === 'XYZ', `${file}: ${key}`);
    }
  }
});
