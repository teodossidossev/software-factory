// sf service (SF-101) with a fake systemctl and loginctl: the unit file sf service install writes
// (KillMode=process, the CPU cap and Nice=10 of SF-116, the shell's PATH and directory settings,
// nothing else), the refusal while a hand-started sf serve answers, the reinstall while the
// service's own sf serve answers (SF-120: rewrite and restart, refused while it is busy), the
// machine without systemd user services, the linger warning, uninstall and status; the watchdog's
// units (the start limit and OnFailure= of the service, the alert and watchdog units and the
// timer), written, enabled and removed with the service; then the CLI with fake systemctl and
// loginctl on PATH.
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { serviceMemoryMax } from '../src/config.js';
import { FactoryError } from '../src/errors.js';
import { alertUnitText, type CommandOutput, type RunCommand, runCommand, serveBusyLines, serviceCommand, type ServiceOptions, uncopiedSettings, unitDir, unitPath, unitText, updateService, watchdogTimerText, watchdogUnitText } from '../src/service.js';
import { callSocket } from '../src/ipc.js';
import { newEnv, runCli, serve, stop, temp } from './support/harness.js';

interface Fake {
  calls: string[];
  run: RunCommand;
}

// systemctl and loginctl as answers by command line; every call logged.
function fakeCommands(answers: Record<string, Partial<CommandOutput>> = {}): Fake {
  const calls: string[] = [];
  return {
    calls,
    run: async (file, args) => {
      const line = [file, ...args].join(' ');
      calls.push(line);
      const answer = answers[line] ?? (file === 'loginctl' ? { stdout: 'Linger=yes\n' } : {});
      return { code: 0, stdout: '', stderr: '', ...answer };
    },
  };
}

function options(home: string, fake: Fake, extra: Partial<ServiceOptions> = {}): ServiceOptions & { lines: string[] } {
  const lines: string[] = [];
  return {
    env: { PATH: '/opt/node/bin:/home/u/.local/bin', HOME: home, SF_STATE_DIR: '/state dir/sf', XDG_CONFIG_HOME: join(home, 'cfg'), SF_GATE: 'off', SF_GITHUB_TOKEN: 'secret', OTHER: 'x' },
    sf: '/opt/sf/factory/bin/sf', cores: 20, memoryMax: '75%', run: fake.run, serveAnswers: async () => false, print: (line) => lines.push(line), home, user: 'u', lines, ...extra,
  };
}

test('a system program (systemctl, prlimit, mkfifo) gets the environment without the Git host tokens', async () => {
  const kept = { SF_NTFY_URL: 'https://ntfy.example/topic', SF_MODEL: 'm', OTHER_TOKEN: 'other' };
  const set: Record<string, string> = { ...kept, SF_GITHUB_TOKEN: 'github-secret', SF_GITLAB_TOKEN: 'gitlab-secret' };
  const saved = Object.keys(set).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, set);
  try {
    // Every name, but only the values set here: a failure prints them, and the rest may hold real secrets.
    const { code, stdout } = await runCommand(process.execPath, ['-p', `JSON.stringify([Object.keys(process.env), ${JSON.stringify(Object.keys(kept))}.map((name) => process.env[name])])`]);
    assert.equal(code, 0);
    const [names, values] = JSON.parse(stdout) as [string[], string[]];
    assert.deepEqual(names.sort(), Object.keys(process.env).filter((name) => name !== 'SF_GITHUB_TOKEN' && name !== 'SF_GITLAB_TOKEN').sort());
    assert.deepEqual(values, Object.values(kept));
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});

test('sf service install writes the unit with KillMode=process, the PATH and the directory settings, and enables it', async () => {
  const home = join(temp, 'service-install');
  const fake = fakeCommands();
  const opts = options(home, fake, { fromEnvFile: ['SF_GITHUB_TOKEN'] });
  await serviceCommand('install', opts);
  const path = unitPath(opts.env, home);
  assert.equal(path, join(home, 'cfg', 'systemd', 'user', 'software-factory.service'));
  const unit = await readFile(path, 'utf8');
  assert.match(unit, /^KillMode=process$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^ExecStart="\/opt\/sf\/factory\/bin\/sf" serve$/m);
  // The limits right after KillMode=process, under the comment that says why.
  const lines = unit.split('\n');
  const kill = lines.indexOf('KillMode=process');
  assert.match(lines[kill + 1]!, /^# .*responsive.*software-factory\.service\.d\//);
  assert.deepEqual(lines.slice(kill + 2, kill + 4), ['CPUQuota=800%', 'Nice=10']);
  const environment = unit.split('\n').filter((line) => line.startsWith('Environment='));
  assert.deepEqual(environment, [
    'Environment="PATH=/opt/node/bin:/home/u/.local/bin"',
    `Environment="XDG_CONFIG_HOME=${join(home, 'cfg')}"`,
    'Environment="SF_STATE_DIR=/state dir/sf"',
  ]);
  // Nothing secret, nothing else.
  assert.doesNotMatch(unit, /secret|SF_GATE|OTHER/);
  assert.deepEqual(fake.calls, ['systemctl --user show-environment', 'loginctl show-user u --property=Linger', 'systemctl --user daemon-reload', 'systemctl --user enable --now software-factory.service software-factory-watchdog.timer']);
  // SF_GATE is the shell's own: named; SF_GITHUB_TOKEN came from a settings file: not.
  assert.ok(opts.lines.includes('Not copied into the unit: SF_GATE. Put them in secrets.env or machine.env (sf info shows where they are), which the service reads.'), opts.lines.join('\n'));
  assert.ok(!opts.lines.some((line) => line.includes('SF_GITHUB_TOKEN')));
  assert.ok(opts.lines.some((line) => line.includes('journalctl --user -u software-factory')));
  assert.ok(opts.lines.some((line) => line.startsWith(`Wrote ${path} `) && line.includes('CPUQuota=800%, Nice=10')), opts.lines.join('\n'));
});

test('the unit caps the CPU at half the cores, at least one and at most eight, at Nice=10, in [Service]', () => {
  for (const [cores, quota] of [[20, '800%'], [32, '800%'], [7, '300%'], [1, '100%']] as const) {
    const lines = unitText('/opt/sf', { PATH: '/bin' }, cores).split('\n');
    const service = lines.indexOf('[Service]');
    const install = lines.indexOf('[Install]');
    const kill = lines.indexOf('KillMode=process');
    const cpu = lines.indexOf(`CPUQuota=${quota}`);
    const nice = lines.indexOf('Nice=10');
    assert.ok(service < kill && kill < cpu && cpu < nice && nice < install, `${cores} cores:\n${lines.join('\n')}`);
    assert.equal(lines.filter((line) => line.startsWith('CPUQuota=')).length, 1);
    assert.equal(lines.filter((line) => line.startsWith('Nice=')).length, 1);
  }
});

test('the unit text escapes specifiers and quotes', () => {
  const unit = unitText('/a b/sf', { PATH: '/x%y:/q"z' }, 20);
  assert.match(unit, /^ExecStart="\/a b\/sf" serve$/m);
  assert.match(unit, /^Environment="PATH=\/x%%y:\/q\\"z"$/m);
});

test('sf service install warns when lingering is off and does not turn it on', async () => {
  const home = join(temp, 'service-linger');
  const fake = fakeCommands({ 'loginctl show-user u --property=Linger': { stdout: 'Linger=no\n' } });
  const opts = options(home, fake);
  await serviceCommand('install', opts);
  assert.ok(opts.lines.some((line) => /lingering is off/.test(line) && line.includes('loginctl enable-linger u')), opts.lines.join('\n'));
  assert.ok(!fake.calls.some((call) => call.includes('enable-linger')));
});

test('sf service install refuses with serve_running while a hand-started sf serve answers, before it writes anything', async () => {
  const home = join(temp, 'service-running');
  const fake = fakeCommands();
  const opts = options(home, fake, { serveAnswers: async () => true });
  await assert.rejects(serviceCommand('install', opts), (error: unknown) => {
    assert.ok(error instanceof FactoryError);
    assert.equal(error.code, 'serve_running');
    assert.match(error.message, /Stop that sf serve first/);
    assert.match(error.message, /keep running/);
    return true;
  });
  assert.equal(existsSync(unitPath(opts.env, home)), false);
  assert.ok(!fake.calls.some((call) => call.includes('enable') || call.includes('daemon-reload')));
});

const MAIN_PID = 'systemctl --user show software-factory --property=MainPID --value';
const RELOADS_OR_RESTARTS = (call: string): boolean => call.includes('daemon-reload') || call.includes('enable') || call.includes('restart');

// The service's own sf serve answers: its pid from ping is the service's MainPID (SF-120).
function ownServe(answers: Record<string, Partial<CommandOutput>> = {}): Fake {
  return fakeCommands({ [MAIN_PID]: { stdout: '4242\n' }, ...answers });
}
const own: Partial<ServiceOptions> = { serveAnswers: async () => true, servePid: async () => 4242, serveBusy: async () => [] };

test('sf service install, while the service\'s own sf serve answers and is idle, rewrites the unit and restarts the service without enable --now', async () => {
  const home = join(temp, 'service-reinstall');
  const fake = ownServe();
  const opts = options(home, fake, own);
  await serviceCommand('install', opts);
  assert.match(await readFile(unitPath(opts.env, home), 'utf8'), /^KillMode=process$/m);
  assert.deepEqual(fake.calls, [
    'systemctl --user show-environment',
    MAIN_PID,
    'loginctl show-user u --property=Linger',
    'systemctl --user daemon-reload',
    'systemctl --user enable software-factory.service',
    'systemctl --user enable --now software-factory-watchdog.timer',
    'systemctl --user restart software-factory.service',
  ]);
  assert.ok(opts.lines.some((line) => line.includes('restarted software-factory') && line.includes('pid 4242') && line.includes('KillMode=process')), opts.lines.join('\n'));
  assert.ok(opts.lines.some((line) => line.startsWith('Wrote ')));
  assert.ok(existsSync(join(unitDir(opts.env, home), 'software-factory-watchdog.timer')));
});

test('sf service install refuses with serve_running when the answering sf serve is not the service\'s own, or that is in doubt', async () => {
  const cases: Array<[string, Fake, Partial<ServiceOptions>]> = [
    ['another pid', ownServe({ [MAIN_PID]: { stdout: '4243\n' } }), own],
    ['no main pid', ownServe({ [MAIN_PID]: { stdout: '0\n' } }), own],
    ['show fails', ownServe({ [MAIN_PID]: { code: 1, stdout: '4242\n', stderr: 'no such unit' } }), own],
    ['no pid in ping', ownServe(), { ...own, servePid: async () => undefined }],
  ];
  for (const [name, fake, extra] of cases) {
    const home = join(temp, `service-by-hand-${name.replaceAll(' ', '-')}`);
    const opts = options(home, fake, extra);
    await assert.rejects(serviceCommand('install', opts), (error: unknown) => {
      assert.ok(error instanceof FactoryError, name);
      assert.equal(error.code, 'serve_running', name);
      assert.match(error.message, /Stop that sf serve first/);
      assert.match(error.message, /keep running/);
      return true;
    });
    assert.equal(existsSync(unitPath(opts.env, home)), false, name);
    assert.ok(!fake.calls.some(RELOADS_OR_RESTARTS), `${name}: ${fake.calls.join(', ')}`);
  }
});

test('serveBusyLines: one line for each check, hand-over and plan revision that serve-busy names; an answer without revisions, from an earlier sf serve, has none', () => {
  const checks = [{ workspace: 'app', ticket: 'T-1' }];
  const handovers = [{ workspace: 'web', ticket: 'H-1', step: 'take_back' }];
  assert.deepEqual(serveBusyLines({ checks, handovers, revisions: [{ workspace: 'app', ticket: 'R-1' }] }), ['the Task check of app/T-1', 'the take_back of web/H-1', 'the plan revision of app/R-1']);
  assert.deepEqual(serveBusyLines({ checks, handovers }), ['the Task check of app/T-1', 'the take_back of web/H-1']);
  assert.deepEqual(serveBusyLines({ checks: [], handovers: [], revisions: [] }), []);
});

test('sf service install refuses with serve_busy while a Task check or a hand-over runs in the service\'s own sf serve, and passes on serveBusy\'s error, writing nothing', async () => {
  const home = join(temp, 'service-busy');
  const fake = ownServe();
  const opts = options(home, fake, { ...own, serveBusy: async () => ['the Task check of app/T-1'] });
  await assert.rejects(serviceCommand('install', opts), (error: unknown) => {
    assert.ok(error instanceof FactoryError);
    assert.equal(error.code, 'serve_busy');
    assert.match(error.message, /pid 4242/);
    assert.match(error.message, /the Task check of app\/T-1/);
    return true;
  });
  assert.equal(existsSync(unitPath(opts.env, home)), false);
  assert.ok(!fake.calls.some(RELOADS_OR_RESTARTS), fake.calls.join(', '));

  const failing = ownServe();
  const updating = options(home, failing, { ...own, serveBusy: async () => { throw new FactoryError('update_in_progress', 'update_in_progress: sf update is running.'); } });
  await assert.rejects(serviceCommand('install', updating), (error: unknown) => error instanceof FactoryError && error.code === 'update_in_progress');
  assert.equal(existsSync(unitPath(updating.env, home)), false);
  assert.ok(!failing.calls.some(RELOADS_OR_RESTARTS), failing.calls.join(', '));
});

test('sf service install fails with systemctl_failed when the restart of the service\'s own sf serve fails', async () => {
  const home = join(temp, 'service-restart-fails');
  const fake = ownServe({ 'systemctl --user restart software-factory.service': { code: 1, stderr: 'boom' } });
  await assert.rejects(serviceCommand('install', options(home, fake, own)), (error: unknown) => error instanceof FactoryError && error.code === 'systemctl_failed' && /restart/.test(error.message) && /boom/.test(error.message));
});

test('without systemd user services, sf service says so', async () => {
  const home = join(temp, 'service-none');
  const fake = fakeCommands({ 'systemctl --user show-environment': { code: 1, stderr: 'Failed to connect to bus: No medium found\n' } });
  for (const command of ['install', 'status', 'uninstall']) {
    await assert.rejects(serviceCommand(command, options(home, fake)), (error: unknown) => error instanceof FactoryError && error.code === 'systemd_unavailable' && /sf serve as before/.test(error.message));
  }
  assert.equal(existsSync(join(home, 'cfg', 'systemd')), false);
});

test('sf service status shows the unit state and the journal; uninstall stops, disables and removes it', async () => {
  const home = join(temp, 'service-status');
  const fake = fakeCommands({
    'systemctl --user show software-factory --property=ActiveState,SubState,UnitFileState,MainPID': { stdout: 'ActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=4242\n' },
    'systemctl --user show software-factory-watchdog.timer --property=ActiveState,LastTriggerUSec': { stdout: 'ActiveState=active\nLastTriggerUSec=Tue 2026-11-10 09:00:00 CET\n' },
  });
  const notYet = options(home, fake);
  await serviceCommand('status', notYet);
  assert.match(notYet.lines.join('\n'), /not installed/);
  await serviceCommand('install', options(home, fake));
  const shown = options(home, fake);
  await serviceCommand('status', shown);
  assert.match(shown.lines.join('\n'), /state: active \(running\), enabled/);
  assert.match(shown.lines.join('\n'), /pid: 4242/);
  assert.match(shown.lines.join('\n'), /^watchdog: software-factory-watchdog\.timer active, last run Tue 2026-11-10 09:00:00 CET$/m);
  assert.match(shown.lines.join('\n'), /logs: journalctl --user -u software-factory/);
  fake.calls.length = 0;
  const removed = options(home, fake);
  await serviceCommand('uninstall', removed);
  assert.deepEqual(fake.calls, ['systemctl --user show-environment', 'systemctl --user disable --now software-factory-watchdog.timer software-factory.service', 'systemctl --user daemon-reload']);
  // The drop-in directory stays, empty.
  assert.deepEqual(await readdir(unitDir(removed.env, home)), ['software-factory.service.d']);
  assert.deepEqual(await readdir(join(unitDir(removed.env, home), 'software-factory.service.d')), []);
});

const UNITS = ['software-factory-alert.service', 'software-factory-watchdog.service', 'software-factory-watchdog.timer', 'software-factory.service'];
const ENV = { PATH: '/opt/node/bin:/x%y', SF_STATE_DIR: '/state dir/sf', SF_GATE: 'off' };
const HEADER = '# Written by sf service install (Software Factory); sf service uninstall removes it.';

test('the service unit has the start limit and the alert unit on failure, under [Unit]', () => {
  const lines = unitText('/opt/sf', ENV, 20).split('\n');
  const unit = lines.indexOf('[Unit]');
  const service = lines.indexOf('[Service]');
  for (const line of ['StartLimitIntervalSec=300', 'StartLimitBurst=5', 'OnFailure=software-factory-alert.service']) {
    const at = lines.indexOf(line);
    assert.ok(unit < at && at < service, `${line}:\n${lines.join('\n')}`);
  }
  assert.ok(lines.includes('Restart=on-failure') && lines.includes('RestartSec=5'));
});

test('the alert unit, the watchdog unit and the timer are exact', () => {
  const environment = ['Environment="PATH=/opt/node/bin:/x%%y"', 'Environment="SF_STATE_DIR=/state dir/sf"'];
  assert.equal(alertUnitText('/a b/sf', ENV), [
    HEADER, '[Unit]', 'Description=Software Factory alert: systemd gave up restarting sf serve', '',
    '[Service]', 'Type=oneshot', 'ExecStart="/a b/sf" health --notify --force', ...environment, '',
  ].join('\n'));
  assert.equal(watchdogUnitText('/a b/sf', ENV), [
    HEADER, '[Unit]', 'Description=Software Factory watchdog (sf health --notify)', '',
    '[Service]', 'Type=oneshot', 'ExecStart="/a b/sf" health --notify', ...environment, '',
  ].join('\n'));
  assert.equal(watchdogTimerText(), [
    HEADER, '[Unit]', 'Description=Software Factory watchdog every five minutes', '',
    '[Timer]', 'OnBootSec=5min', 'OnUnitActiveSec=5min', 'Unit=software-factory-watchdog.service', '',
    '[Install]', 'WantedBy=timers.target', '',
  ].join('\n'));
  // The services carry the main unit's Environment= lines.
  assert.deepEqual(unitText('/a b/sf', ENV, 20).split('\n').filter((line) => line.startsWith('Environment=')), environment);
});

test('sf service install writes the four units next to each other and enables the service and the timer; uninstall removes all four', async () => {
  const home = join(temp, 'service-watchdog');
  const fake = fakeCommands();
  const opts = options(home, fake);
  await serviceCommand('install', opts);
  const dir = unitDir(opts.env, home);
  assert.deepEqual((await readdir(dir)).sort(), [...UNITS, 'software-factory.service.d']);
  assert.equal(await readFile(join(dir, 'software-factory-alert.service'), 'utf8'), alertUnitText('/opt/sf/factory/bin/sf', opts.env));
  assert.equal(await readFile(join(dir, 'software-factory-watchdog.service'), 'utf8'), watchdogUnitText('/opt/sf/factory/bin/sf', opts.env));
  assert.equal(await readFile(join(dir, 'software-factory-watchdog.timer'), 'utf8'), watchdogTimerText());
  assert.equal(fake.calls.filter((call) => call.includes(' enable ')).length, 1);
  assert.match(fake.calls.at(-1)!, /enable --now software-factory\.service software-factory-watchdog\.timer$/);
  assert.ok(opts.lines.some((line) => line.includes('software-factory-watchdog.timer') && line.includes('software-factory-alert.service')), opts.lines.join('\n'));

  // An install from before the watchdog: systemctl refuses the pair, each is disabled alone.
  await rm(join(dir, 'software-factory-watchdog.timer'));
  const old = fakeCommands({ 'systemctl --user disable --now software-factory-watchdog.timer software-factory.service': { code: 1, stderr: 'Unit file software-factory-watchdog.timer does not exist.' } });
  const removed = options(home, old);
  await serviceCommand('uninstall', removed);
  assert.deepEqual(old.calls, [
    'systemctl --user show-environment',
    'systemctl --user disable --now software-factory-watchdog.timer software-factory.service',
    'systemctl --user disable --now software-factory-watchdog.timer',
    'systemctl --user disable --now software-factory.service',
    'systemctl --user daemon-reload',
  ]);
  assert.deepEqual(await readdir(dir), ['software-factory.service.d']);
  // Nothing left: not installed.
  const again = options(home, fakeCommands());
  await serviceCommand('uninstall', again);
  assert.match(again.lines.join('\n'), /not installed/);
});

test('sf service status says when the watchdog timer is missing or never ran', async () => {
  const home = join(temp, 'service-timer-status');
  const fake = fakeCommands({ 'systemctl --user show software-factory-watchdog.timer --property=ActiveState,LastTriggerUSec': { stdout: 'ActiveState=inactive\nLastTriggerUSec=n/a\n' } });
  await serviceCommand('install', options(home, fake));
  const never = options(home, fake);
  await serviceCommand('status', never);
  assert.match(never.lines.join('\n'), /^watchdog: software-factory-watchdog\.timer inactive, last run never$/m);
  await rm(join(unitDir(never.env, home), 'software-factory-watchdog.timer'));
  const missing = options(home, fake);
  await serviceCommand('status', missing);
  assert.match(missing.lines.join('\n'), /^watchdog: not installed; run sf service install again/m);
});

// The memory drop-in (SF-410).
const dropinOf = (env: NodeJS.ProcessEnv, home: string): string => join(unitDir(env, home), 'software-factory.service.d', 'memory.conf');
const dropinText = (limit?: string): string => [HEADER, '[Service]', 'OOMPolicy=continue', ...(limit === undefined ? [] : [`MemoryMax=${limit}`]), ''].join('\n');

// fake, with each call logged next to what the memory drop-in held at that moment (absent: none).
function seeing(fake: Fake, dropin: string): Fake & { seen: string[] } {
  const seen: string[] = [];
  return {
    calls: fake.calls,
    seen,
    run: async (file, args) => {
      const held = await readFile(dropin, 'utf8').catch(() => 'absent');
      seen.push(`${[file, ...args].join(' ')} <- ${held === 'absent' ? 'absent' : held.split('\n').filter((line) => line.startsWith('MemoryMax=') || line === 'stale').join(',') || 'no MemoryMax'}`);
      return fake.run(file, args);
    },
  };
}

test('SF_SERVICE_MEMORY_MAX: 75% when unset or empty; off, 1% to 100% and bytes with K, M, G or T within a safe integer are kept as written; anything else is invalid_config', () => {
  assert.equal(serviceMemoryMax({}), '75%');
  assert.equal(serviceMemoryMax({ SF_SERVICE_MEMORY_MAX: '' }), '75%');
  for (const value of ['off', '1%', '75%', '100%', '48G', '1', '512M', '1024K', '2T', '8191T', String(Number.MAX_SAFE_INTEGER)]) {
    assert.equal(serviceMemoryMax({ SF_SERVICE_MEMORY_MAX: value }), value);
  }
  for (const value of ['0%', '101%', '48g', '8192T', String(Number.MAX_SAFE_INTEGER + 1), '0', '0G', '-1G', '1.5G', '48GB', ' 48G', '48G ', '%', '50 %', 'OFF', 'none', 'infinity', '1e9']) {
    assert.throws(() => serviceMemoryMax({ SF_SERVICE_MEMORY_MAX: value }), (error: unknown) => {
      assert.ok(error instanceof FactoryError, value);
      assert.equal(error.code, 'invalid_config', value);
      assert.match(error.message, /SF_SERVICE_MEMORY_MAX/);
      assert.ok(error.message.includes(`"${value}"`), error.message);
      return true;
    });
  }
});

test('sf service install writes memory.conf exactly, the default, a byte limit and off, replacing what was there, before the reload', async () => {
  for (const [limit, expected] of [['75%', dropinText('75%')], ['48G', dropinText('48G')], ['off', dropinText()]] as const) {
    const home = join(temp, `service-memory-${limit.replace('%', 'pct')}`);
    const dropin = dropinOf(options(home, fakeCommands()).env, home);
    // A memory.conf of the user's or an old install: replaced whole.
    await mkdir(join(dropin, '..'), { recursive: true });
    await writeFile(dropin, '[Service]\nstale\nMemoryMax=48G\n');
    const fake = seeing(fakeCommands(), dropin);
    const opts = options(home, fake, { memoryMax: limit });
    await serviceCommand('install', opts);
    assert.equal(await readFile(dropin, 'utf8'), expected);
    const memory = limit === 'off' ? 'no MemoryMax' : `MemoryMax=${limit}`;
    assert.deepEqual(fake.seen, [
      'systemctl --user show-environment <- stale,MemoryMax=48G',
      `loginctl show-user u --property=Linger <- ${memory}`,
      `systemctl --user daemon-reload <- ${memory}`,
      `systemctl --user enable --now software-factory.service software-factory-watchdog.timer <- ${memory}`,
    ]);
    assert.ok(opts.lines.some((line) => line.startsWith(`Wrote ${dropin} (OOMPolicy=continue, `) && line.includes(limit === 'off' ? 'no MemoryMax' : `MemoryMax=${limit}`)), opts.lines.join('\n'));
  }
});

test('sf service install replaces a link at memory.conf with a file, leaving its target alone', async () => {
  const home = join(temp, 'service-memory-link');
  const dropin = dropinOf(options(home, fakeCommands()).env, home);
  await mkdir(join(dropin, '..'), { recursive: true });
  const target = join(home, 'elsewhere.conf');
  await writeFile(target, 'mine\n');
  await symlink(target, dropin);
  await serviceCommand('install', options(home, fakeCommands()));
  assert.equal((await lstat(dropin)).isFile(), true);
  assert.equal(await readFile(dropin, 'utf8'), dropinText('75%'));
  assert.equal(await readFile(target, 'utf8'), 'mine\n');
});

test('sf service install without a memory limit is invalid_config before anything is written or systemctl runs', async () => {
  const home = join(temp, 'service-memory-missing');
  const fake = fakeCommands();
  const opts = options(home, fake);
  delete opts.memoryMax;
  await assert.rejects(serviceCommand('install', opts), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_config' && /SF_SERVICE_MEMORY_MAX/.test(error.message));
  assert.deepEqual(fake.calls, []);
  assert.equal(existsSync(join(home, 'cfg')), false);
});

test('sf service uninstall removes memory.conf before the reload and keeps the other drop-ins and the folder', async () => {
  const home = join(temp, 'service-memory-uninstall');
  await serviceCommand('install', options(home, fakeCommands()));
  const dropin = dropinOf(options(home, fakeCommands()).env, home);
  const sibling = join(dropin, '..', 'limits.conf');
  await writeFile(sibling, '[Service]\nTasksMax=500\n');
  const fake = seeing(fakeCommands(), dropin);
  const removed = options(home, fake);
  delete removed.memoryMax;
  await serviceCommand('uninstall', removed);
  assert.deepEqual(fake.seen, [
    'systemctl --user show-environment <- MemoryMax=75%',
    'systemctl --user disable --now software-factory-watchdog.timer software-factory.service <- MemoryMax=75%',
    'systemctl --user daemon-reload <- absent',
  ]);
  assert.deepEqual(await readdir(join(dropin, '..')), ['limits.conf']);
  assert.equal(await readFile(sibling, 'utf8'), '[Service]\nTasksMax=500\n');
});

test('sf service uninstall with only memory.conf left removes it and reloads without disabling anything; the folder and its other files stay', async () => {
  const home = join(temp, 'service-memory-orphan');
  const dropin = dropinOf(options(home, fakeCommands()).env, home);
  await mkdir(join(dropin, '..'), { recursive: true });
  await writeFile(dropin, dropinText('48G'));
  await writeFile(join(dropin, '..', 'limits.conf'), '[Service]\nTasksMax=500\n');
  const fake = seeing(fakeCommands(), dropin);
  const removed = options(home, fake);
  await serviceCommand('uninstall', removed);
  assert.deepEqual(fake.seen, ['systemctl --user show-environment <- MemoryMax=48G', 'systemctl --user daemon-reload <- absent']);
  assert.deepEqual(await readdir(join(dropin, '..')), ['limits.conf']);
  assert.match(removed.lines.join('\n'), /not installed.*removed its memory drop-in/);
  // Then nothing is left to remove: no reload.
  const again = fakeCommands();
  await serviceCommand('uninstall', options(home, again));
  assert.deepEqual(again.calls, ['systemctl --user show-environment']);
});

test("updateService's restart and start rewrite memory.conf and reload before the restart or start; without a memory limit they refuse before either", async () => {
  for (const action of ['restart', 'start'] as const) {
    const home = join(temp, `service-memory-update-${action}`);
    await serviceCommand('install', options(home, fakeCommands()));
    const dropin = dropinOf(options(home, fakeCommands()).env, home);
    await writeFile(dropin, '[Service]\nstale\n');
    const fake = seeing(fakeCommands(), dropin);
    await updateService(options(home, fake, { memoryMax: '48G' }))[action]();
    assert.deepEqual(fake.seen, ['systemctl --user daemon-reload <- MemoryMax=48G', `systemctl --user ${action} software-factory <- MemoryMax=48G`]);
    assert.equal(await readFile(dropin, 'utf8'), dropinText('48G'));

    await writeFile(dropin, '[Service]\nstale\n');
    const missing = fakeCommands();
    const opts = options(home, missing);
    delete opts.memoryMax;
    await assert.rejects(updateService(opts)[action](), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_config' && /SF_SERVICE_MEMORY_MAX/.test(error.message));
    assert.deepEqual(missing.calls, []);
    assert.equal(await readFile(dropin, 'utf8'), '[Service]\nstale\n');
  }
});

test('SF_SERVICE_MEMORY_MAX is never named as a setting left out of the unit, nor copied into it', () => {
  assert.deepEqual(uncopiedSettings({ SF_SERVICE_MEMORY_MAX: '48G', SF_GATE: 'off', SF_TEST_HEAP_MB: '2048' }), ['SF_GATE', 'SF_TEST_HEAP_MB']);
  assert.doesNotMatch(unitText('/opt/sf', { PATH: '/bin', SF_SERVICE_MEMORY_MAX: '48G' }, 20), /SF_SERVICE_MEMORY_MAX|MemoryMax/);
});

// A fake systemctl and loginctl on PATH, logging their arguments; with mainPid, systemctl prints it
// for a call that asks for the MainPID.
async function fakeBin(dir: string, systemctlExit = 0, mainPid?: number): Promise<string> {
  await mkdir(dir, { recursive: true });
  const systemctl = `${mainPid === undefined ? '' : `case "$*" in *MainPID*) echo ${mainPid};; esac\n`}exit ${systemctlExit}`;
  for (const [name, body] of [['systemctl', systemctl], ['loginctl', 'echo Linger=yes']] as const) {
    const file = join(dir, name);
    await writeFile(file, `#!/bin/sh\necho "${name} $*" >> "${join(dir, 'calls.log')}"\n${body}\n`);
    await chmod(file, 0o755);
  }
  return dir;
}

test('the CLI: sf service install writes the unit under the user config, refuses while sf serve answers; without systemd it says so', async () => {
  const bin = await fakeBin(join(temp, 'service-cli-bin'));
  const env = await newEnv('service-cli');
  env.extra = { PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: join(env.home, '.config') };
  const served = await serve(env);
  try {
    const refused = await runCli(env, ['service', 'install']);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /serve_running/);
    assert.equal(existsSync(join(env.home, '.config', 'systemd', 'user', 'software-factory.service')), false);
  } finally {
    await stop(served);
  }
  const installed = await runCli(env, ['service', 'install']);
  assert.equal(installed.code, 0, installed.stderr);
  const unit = await readFile(join(env.home, '.config', 'systemd', 'user', 'software-factory.service'), 'utf8');
  assert.match(unit, /^KillMode=process$/m);
  assert.match(unit, /bin\/sf" serve$/m);
  assert.match(unit, /^CPUQuota=\d+00%$/m);
  assert.match(unit, /^Nice=10$/m);
  assert.match(unit, new RegExp(`^Environment="SF_STATE_DIR=${env.state}"$`, 'm'));
  assert.match(await readFile(join(bin, 'calls.log'), 'utf8'), /systemctl --user enable --now software-factory/);
  // Usage errors.
  assert.equal((await runCli(env, ['service'])).code, 2);
  const none = await fakeBin(join(temp, 'service-cli-none'), 1);
  env.extra = { PATH: `${none}:${process.env.PATH}` };
  const missing = await runCli(env, ['service', 'status']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /systemd_unavailable/);
});

test("the CLI: SF_SERVICE_MEMORY_MAX of the shell wins over machine.env's, machine.env's over the default; it reaches memory.conf only, never the unit or the notices", async () => {
  const bin = await fakeBin(join(temp, 'service-cli-memory-bin'));
  const env = await newEnv('service-cli-memory');
  const config = join(env.home, '.config');
  const dropin = join(config, 'systemd', 'user', 'software-factory.service.d', 'memory.conf');
  env.extra = { PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: config };
  const installed = await runCli(env, ['service', 'install']);
  assert.equal(installed.code, 0, installed.stderr);
  assert.equal(await readFile(dropin, 'utf8'), dropinText('75%'));
  await mkdir(env.config, { recursive: true });
  await writeFile(join(env.config, 'machine.env'), 'SF_SERVICE_MEMORY_MAX=40G\n');
  const fromFile = await runCli(env, ['service', 'install']);
  assert.equal(fromFile.code, 0, fromFile.stderr);
  assert.equal(await readFile(dropin, 'utf8'), dropinText('40G'));
  env.extra = { ...env.extra, SF_SERVICE_MEMORY_MAX: '48G' };
  const fromShell = await runCli(env, ['service', 'install']);
  assert.equal(fromShell.code, 0, fromShell.stderr);
  assert.equal(await readFile(dropin, 'utf8'), dropinText('48G'));
  const unit = await readFile(join(config, 'systemd', 'user', 'software-factory.service'), 'utf8');
  assert.doesNotMatch(unit, /SF_SERVICE_MEMORY_MAX|MemoryMax/);
  assert.doesNotMatch(fromShell.stdout, /SF_SERVICE_MEMORY_MAX/);
  assert.match(fromShell.stdout, /MemoryMax=48G/);
});

test('the CLI: an invalid SF_SERVICE_MEMORY_MAX refuses sf service install before anything is written or systemctl runs; status and uninstall do not read it', async () => {
  const bin = await fakeBin(join(temp, 'service-cli-memory-invalid-bin'));
  const env = await newEnv('service-cli-memory-invalid');
  const config = join(env.home, '.config');
  const units = join(config, 'systemd', 'user');
  env.extra = { PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: config, SF_SERVICE_MEMORY_MAX: '48g' };
  const refused = await runCli(env, ['service', 'install']);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /^sf: SF_SERVICE_MEMORY_MAX must be off, .*got "48g"\.$/m);
  assert.equal(existsSync(units), false);
  assert.equal(existsSync(join(bin, 'calls.log')), false);
  // Installed with a valid value, then status and uninstall with the invalid one.
  env.extra = { ...env.extra, SF_SERVICE_MEMORY_MAX: 'off' };
  assert.equal((await runCli(env, ['service', 'install'])).code, 0);
  assert.equal(await readFile(join(units, 'software-factory.service.d', 'memory.conf'), 'utf8'), dropinText());
  env.extra = { ...env.extra, SF_SERVICE_MEMORY_MAX: '101%' };
  const status = await runCli(env, ['service', 'status']);
  assert.equal(status.code, 0, status.stderr);
  const uninstalled = await runCli(env, ['service', 'uninstall']);
  assert.equal(uninstalled.code, 0, uninstalled.stderr);
  assert.equal(existsSync(join(units, 'software-factory.service.d', 'memory.conf')), false);
  assert.equal(existsSync(join(units, 'software-factory.service')), false);
});

test('the CLI: sf service install, while the service\'s own sf serve answers (its pid is the MainPID), rewrites the unit and restarts the service', async () => {
  const env = await newEnv('service-cli-own');
  const served = await serve(env);
  try {
    const pid = served.child.pid!;
    const bin = await fakeBin(join(temp, 'service-cli-own-bin'), 0, pid);
    env.extra = { PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: join(env.home, '.config') };
    const installed = await runCli(env, ['service', 'install']);
    assert.equal(installed.code, 0, installed.stderr);
    assert.match(installed.stdout, new RegExp(`restarted software-factory .*pid ${pid}`));
    assert.equal(existsSync(join(env.home, '.config', 'systemd', 'user', 'software-factory.service')), true);
    const calls = await readFile(join(bin, 'calls.log'), 'utf8');
    assert.match(calls, /systemctl --user restart software-factory\.service/);
    assert.doesNotMatch(calls, /enable --now software-factory\.service/);
    assert.match(calls, /systemctl --user enable --now software-factory-watchdog\.timer/);
    const ping = await callSocket(env.state, { command: 'ping', args: [] });
    assert.ok(ping.ok);
    assert.equal((ping.result as { pid?: number }).pid, pid);
  } finally {
    await stop(served);
  }
});
