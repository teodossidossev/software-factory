// One run of the daily worklog's proposal command (src/worklog-run.ts) with real scripts: the date
// as its one argument, no shell, the worklog folder as its directory, an environment with no SF_*
// variable but SF_CONFIG_DIR and SF_STATE_DIR, the strict versioned proposal, and every failure
// (a non-zero exit, output that is not JSON, a wrong date, unknown keys, no version, a timeout that
// kills the whole group) kept as the reason and the log; through the Worklog service, a valid run
// makes a pending day and a failed one a failed day with the log.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { saveRegistry } from '../src/registry.js';
import { commandEnvironment, LOG_BYTES, parseProposal, runProposal } from '../src/worklog-run.js';
import { Worklog } from '../src/worklog.js';

let temp: string;
let count = 0;
before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'sf-worklog-run-'));
});
after(async () => {
  await rm(temp, { recursive: true, force: true });
});

const DATE = '2026-11-09';
const proposal = (date = DATE, extra: Record<string, unknown> = {}): string => JSON.stringify({
  version: 1, date, rows: [{ issue: 'ABC-1', minutes: 90, comment: 'review', kind: 'task' }], left_out: [], meetings: [], ...extra,
});

// A script of its own (sh), executable, and a fresh state and config directory.
async function script(body: string): Promise<{ command: string; stateDir: string; configDir: string }> {
  count += 1;
  const command = join(temp, `propose-${count}.sh`);
  await writeFile(command, `#!/bin/sh\n${body}\n`);
  await chmod(command, 0o700);
  return { command, stateDir: join(temp, `state-${count}`), configDir: join(temp, `config-${count}`) };
}

test('a valid proposal: the date as the one argument, no shell, the worklog folder as cwd, no SF_* variable but the two directories', async () => {
  const { command, stateDir, configDir } = await script(`printf 'ARGS %s|%s\\n' "$#" "$1" >&2; pwd >&2; env >&2; echo '${proposal()}'`);
  const env = { ...process.env, SF_NTFY_TOKEN: 'secret-token', SF_GATE: 'off', SF_STATE_DIR: '/elsewhere', HOME: '/home/someone' };
  const outcome = await runProposal(command, DATE, { stateDir, configDir, env });
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.reason);
  assert.ok(outcome.ok);
  assert.equal(outcome.proposal.rows[0]!.issue, 'ABC-1');
  const lines = outcome.log.split('\n');
  assert.ok(lines.includes(`ARGS 1|${DATE}`), outcome.log);
  assert.ok(lines.includes(join(stateDir, 'worklog')), outcome.log);
  const sf = lines.filter((line) => line.startsWith('SF_')).sort();
  assert.deepEqual(sf, [`SF_CONFIG_DIR=${configDir}`, `SF_STATE_DIR=${stateDir}`]);
  assert.ok(lines.includes('HOME=/home/someone'));
  assert.ok(lines.some((line) => line.startsWith('PATH=')));
  assert.ok(!outcome.log.includes('secret-token'));
  assert.equal(lines.at(-2), '[exit code 0]');
  // The environment on its own: the sessions' names (SHLVL always), HOME, PATH and the two directories.
  assert.deepEqual(Object.keys(commandEnvironment({ SF_X: '1', PATH: '/bin', LANG: 'C' }, '/c', '/s')).sort(), ['HOME', 'LANG', 'PATH', 'SF_CONFIG_DIR', 'SF_STATE_DIR', 'SHLVL']);
  // Relative directories reach the command absolute, as the factory resolves them, not against worklog/.
  const relative = commandEnvironment({ PATH: '/bin' }, 'config', '../state');
  assert.deepEqual([relative.SF_CONFIG_DIR, relative.SF_STATE_DIR], [resolve('config'), resolve('../state')]);
  const fromRelative = await script(`printf '%s|%s\\n' "$SF_STATE_DIR" "$SF_CONFIG_DIR" >&2; echo '${proposal()}'`);
  const here = process.cwd();
  process.chdir(temp);
  try {
    const ran = await runProposal(fromRelative.command, DATE, { stateDir: 'relative-state', configDir: 'relative-config', env: { PATH: process.env.PATH } });
    assert.ok(ran.ok, ran.ok ? '' : ran.reason);
    assert.ok(ran.log.startsWith(`${join(temp, 'relative-state')}|${join(temp, 'relative-config')}\n`), ran.log);
  } finally {
    process.chdir(here);
  }
});

test('each failure is the reason and the log: a non-zero exit, output that is not JSON, a wrong date, unknown keys, no version, a missing command', async () => {
  const cases: Array<[string, RegExp]> = [
    ['echo "cannot reach the calendar" >&2; exit 3', /exited with code 3/],
    ['echo "not json"', /not one JSON document \(it starts with "not json"\)/],
    ['true', /it printed nothing/],
    [`echo '${proposal('2026-11-06')}'`, /proposed 2026-11-06 when asked for 2026-11-09/],
    [`echo '${proposal(DATE, { extra: 1 })}'`, /not valid .*\(root\): Unrecognized key/],
    [`echo '${JSON.stringify({ date: DATE, rows: [], left_out: [], meetings: [] })}'`, /version/],
    [`echo '${JSON.stringify({ version: 1, date: DATE, rows: [{ issue: 'ABC-1', minutes: 30, comment: '', kind: 'task', who: 'x' }], left_out: [], meetings: [] })}'`, /rows\.0: Unrecognized key/],
    [`echo '${JSON.stringify({ version: 2, date: DATE, rows: [], left_out: [], meetings: [] })}'`, /version/],
    [`echo '${JSON.stringify({ version: 1, date: DATE, rows: [{ issue: 'abc', minutes: 721, comment: '', kind: 'task' }], left_out: [], meetings: [] })}'`, /rows\.0\.issue: must be a Jira issue key.*rows\.0\.minutes/],
  ];
  for (const [body, reason] of cases) {
    const { command, stateDir, configDir } = await script(body);
    const outcome = await runProposal(command, DATE, { stateDir, configDir });
    assert.equal(outcome.ok, false, body);
    assert.ok(!outcome.ok);
    assert.match(outcome.reason, reason, body);
    assert.match(outcome.log, /\[exit code \d+\]\n$/, body);
  }
  const failed = await runProposal(join(temp, 'missing.sh'), DATE, { stateDir: join(temp, 'state-missing'), configDir: temp });
  assert.ok(!failed.ok);
  assert.match(failed.reason, /could not be started \(ENOENT\)/);
  assert.match(failed.log, /not started: ENOENT/);
  assert.equal(parseProposal(proposal(), DATE).ok, true);
  // No bound beyond the contract: many rows, left out items and meetings, any worklog_id string.
  const many = Array.from({ length: 300 }, (_unused, index) => ({ issue: `ABC-${index + 1}`, minutes: 1, comment: '', kind: 'task', worklog_id: index === 0 ? '' : 'x'.repeat(200) }));
  const long = parseProposal(JSON.stringify({ version: 1, date: DATE, rows: many, left_out: many.map(() => ({ label: 'l', reason: 'r' })), meetings: many.map(() => ({ start: '09:00', end: '09:01', title: 't' })) }), DATE);
  assert.equal(long.ok, true, long.ok ? '' : long.reason);
});

test('the run ends only once the whole group is gone: a process that ignores SIGTERM and closed its pipes is killed after the grace', async () => {
  // The background process ignores SIGTERM, holds none of the run's pipes and would sleep on.
  const { command, stateDir, configDir } = await script(`(trap '' TERM; exec sleep 30) </dev/null >/dev/null 2>&1 &\necho "left $!" >&2\necho '${proposal()}'`);
  const started = Date.now();
  const outcome = await runProposal(command, DATE, { stateDir, configDir, killAfterMs: 300 });
  assert.ok(outcome.ok, outcome.ok ? '' : outcome.reason);
  assert.ok(Date.now() - started < 5_000);
  const pid = Number(/^left (\d+)$/m.exec(outcome.log)![1]);
  assert.throws(() => process.kill(pid, 0), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH', 'the process that ignored SIGTERM is gone when the run ends');
  assert.doesNotMatch(outcome.log, /did not end/);
});

test('stdout of any size: a proposal of over 64 MB is read whole from its file, which is removed after the run', async () => {
  const { command, stateDir, configDir } = await script(`exec node -e '
const rows = Array.from({ length: 280000 }, (_, index) => ({ issue: "ABC-" + (index + 1), minutes: 1, comment: "x".repeat(200), kind: "task" }));
process.stdout.write(JSON.stringify({ version: 1, date: process.argv[1], rows, left_out: [], meetings: [] }));
' "$1"`);
  const outcome = await runProposal(command, DATE, { stateDir, configDir });
  assert.ok(outcome.ok, outcome.ok ? '' : outcome.reason);
  assert.equal(outcome.proposal.rows.length, 280000);
  assert.deepEqual((await readdir(join(stateDir, 'worklog'))).filter((name) => name.startsWith('.stdout-')), []);
});

test('a failed write of stdout\'s file stops the run at once with that failure as its reason, and the file is removed', async () => {
  // A command that writes stdout without end.
  const { command, stateDir, configDir } = await script('exec yes "{}"');
  let made = '';
  const output = async (path: string): Promise<Writable> => {
    made = path;
    await writeFile(path, '', { mode: 0o600 });
    return new Writable({ write: (_chunk, _encoding, done) => done(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })) });
  };
  const started = Date.now();
  const outcome = await runProposal(command, DATE, { stateDir, configDir, killAfterMs: 300, output });
  assert.ok(Date.now() - started < 10_000, 'stopped at the failure, not at the timeout');
  assert.ok(!outcome.ok);
  assert.match(outcome.reason, /^The command's output could not be written to its file in the worklog folder \(ENOSPC\); the run was stopped\./);
  assert.match(outcome.log, /\[ended by SIGTERM\]\n$/);
  assert.equal(existsSync(made), false);
});

test('a timeout stops the whole process group and fails with the log; a long log keeps its last 64 KB with a mark', async () => {
  const { command, stateDir, configDir } = await script('echo "started" >&2; sleep 30 & wait');
  const started = Date.now();
  const outcome = await runProposal(command, DATE, { stateDir, configDir, timeoutMs: 300 });
  assert.ok(Date.now() - started < 10_000, 'the group was killed, sleep and all');
  assert.ok(!outcome.ok);
  assert.match(outcome.reason, /did not end within/);
  assert.match(outcome.log, /^started\n/);
  assert.match(outcome.log, /\[ended by SIGTERM\]\n$|\[exit code \d+\]\n$/);
  const long = await script(`i=0; while [ $i -lt 2000 ]; do printf '%080d\\n' $i >&2; i=$((i+1)); done; exit 1`);
  const cut = await runProposal(long.command, DATE, { stateDir: long.stateDir, configDir: long.configDir });
  assert.ok(!cut.ok);
  assert.ok(Buffer.byteLength(cut.log) <= LOG_BYTES);
  assert.match(cut.log, /^\[the log's start is cut/);
  assert.match(cut.log, /0{76}1999\n\[exit code 1\]\n$/);
});

test('through the service: a valid run makes a pending day, a failed one a failed day with its reason and log', async () => {
  const good = await script(`echo "3 meetings read" >&2; echo '${proposal()}'`);
  await saveRegistry({ workspaces: {}, worklog: { on: true, command: good.command } }, good.configDir);
  const now = new Date(2026, 10, 10, 9, 0);
  const worklog = new Worklog({ stateDir: good.stateDir, configDir: good.configDir, now: () => now });
  assert.deepEqual(await worklog.start(DATE), { date: DATE, state: 'proposing' });
  await worklog.settled();
  const day = await worklog.show(DATE);
  assert.equal(day.state, 'pending');
  assert.deepEqual(day.rows.map((row) => [row.issue, row.minutes, row.action, row.start]), [['ABC-1', 90, 'add', '09:00']]);
  // The log of a successful run is kept and served too.
  assert.equal(day.run_log, '3 meetings read\n[exit code 0]\n');
  const bad = await script('echo "token expired" >&2; exit 2');
  await saveRegistry({ workspaces: {}, worklog: { on: true, command: bad.command } }, good.configDir);
  await worklog.start(DATE);
  await worklog.settled();
  const failed = await worklog.show(DATE);
  assert.equal(failed.state, 'failed');
  assert.match(failed.failure!.reason, /exited with code 2/);
  assert.equal(failed.failure!.log, 'token expired\n[exit code 2]\n');
  assert.equal(failed.run_log, 'token expired\n[exit code 2]\n');
  // The rows of the earlier proposal stay for the next run.
  assert.equal(failed.rows.length, 1);
});
