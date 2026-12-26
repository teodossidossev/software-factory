// The settings files: parsing, the default paths, precedence of variables already set and of the
// earlier file, a missing file, what is refused, and `sf` reading them (sf info shows what it read).
import assert from 'node:assert/strict';
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { EnvFileError, envFilePaths, loadEnvFile, parseEnvFile } from '../src/env-file.js';
import { newEnv, runCli, temp } from './support/harness.js';

test('parseEnvFile: KEY=VALUE, comments, export, quotes; a malformed line is refused', () => {
  const parsed = parseEnvFile('# comment\n\nA=1\nexport B = two words \nC="quoted # not a comment"\nD=\'single\'\nE=\n');
  assert.deepEqual(parsed, { A: '1', B: 'two words', C: 'quoted # not a comment', D: 'single', E: '' });
  assert.throws(() => parseEnvFile('not a line'), { code: 'invalid_env_file' });
  assert.throws(() => parseEnvFile('1A=x'), { code: 'invalid_env_file' });
  // The line by its number, over the comments and the empty lines too, and nothing of what it holds.
  assert.throws(() => parseEnvFile('# comment\n\nA=1\nglpat-bare-secret\n'), { code: 'invalid_env_file', message: 'Not a KEY=VALUE line: line 4.' });
  assert.throws(() => parseEnvFile('bare-secret'), { code: 'invalid_env_file', message: 'Not a KEY=VALUE line: line 1.' });
});

test('envFilePaths: secrets.env and machine.env of the config directory by default, SF_ENV_FILE alone when set, none when it is empty; every path absolute', () => {
  assert.deepEqual(envFilePaths({ XDG_CONFIG_HOME: '/x' }), ['/x/software-factory/secrets.env', '/x/software-factory/machine.env']);
  assert.deepEqual(envFilePaths({ SF_CONFIG_DIR: '/c' }), ['/c/secrets.env', '/c/machine.env']);
  assert.deepEqual(envFilePaths({ SF_CONFIG_DIR: '/c', SF_ENV_FILE: '/elsewhere/env' }), ['/elsewhere/env']);
  assert.deepEqual(envFilePaths({ SF_CONFIG_DIR: '/c', SF_ENV_FILE: '' }), []);
  assert.deepEqual(envFilePaths({ SF_CONFIG_DIR: 'conf' }), ['secrets.env', 'machine.env'].map((name) => `${process.cwd()}/conf/${name}`));
  assert.deepEqual(envFilePaths({ SF_ENV_FILE: 'own.env' }), [`${process.cwd()}/own.env`]);
});

// A settings folder with these files, and an environment that names it.
async function settingsFolder(name: string, files: Record<string, string>): Promise<{ dir: string; env: NodeJS.ProcessEnv }> {
  const dir = join(temp, name);
  await mkdir(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    await writeFile(join(dir, file), text);
  }
  return { dir, env: { SF_CONFIG_DIR: dir } };
}

// The EnvFileError of loadEnvFile for env, which it leaves as it was.
function loadFailure(env: NodeJS.ProcessEnv): EnvFileError {
  const before = { ...env };
  let failure: unknown;
  assert.throws(() => loadEnvFile(env), (error: unknown) => {
    failure = error;
    return true;
  });
  assert.ok(failure instanceof EnvFileError);
  assert.equal(failure.code, 'invalid_env_file');
  assert.deepEqual(env, before);
  return failure;
}

test('loadEnvFile: sets only unset variables, reports them, and a missing file sets nothing; the first of the files that has a name counts, also with an empty value', async () => {
  const { dir, env: folder } = await settingsFolder('env-file', { 'machine.env': 'SF_MODEL=claude-opus-5-5\nSF_NOTIFY_ITERATIONS=on\n' });
  const path = join(dir, 'machine.env');
  const env: NodeJS.ProcessEnv = { SF_MODEL: 'kept' };
  assert.deepEqual(loadEnvFile(env, [path]), ['SF_NOTIFY_ITERATIONS']);
  assert.deepEqual(env, { SF_MODEL: 'kept', SF_NOTIFY_ITERATIONS: 'on' });
  assert.deepEqual(loadEnvFile(env, [join(dir, 'missing.env')]), []);
  assert.deepEqual(loadEnvFile({ ...env, SF_ENV_FILE: '' }), []);

  await writeFile(join(dir, 'secrets.env'), 'SF_A=secrets\nSF_EMPTY=\nSF_HAD=secrets\n');
  await writeFile(path, 'SF_A=machine\nSF_B=machine\nSF_EMPTY=machine\n');
  const all = { ...folder, SF_HAD: '' };
  assert.deepEqual(loadEnvFile(all), ['SF_A', 'SF_EMPTY', 'SF_B']);
  assert.deepEqual(all, { SF_CONFIG_DIR: dir, SF_HAD: '', SF_A: 'secrets', SF_EMPTY: '', SF_B: 'machine' });
});

test('loadEnvFile: a broken or unreadable later file is named and sets nothing from the earlier ones', async () => {
  const { dir, env } = await settingsFolder('env-file-broken', { 'secrets.env': 'SF_A=a\n', 'machine.env': '# c\nbare-secret\n' });
  const broken = loadFailure(env);
  assert.deepEqual([broken.file, broken.line, broken.message], ['machine.env', 2, 'machine.env: Not a KEY=VALUE line: line 2.']);
  await rm(join(dir, 'machine.env'));
  await mkdir(join(dir, 'machine.env'));
  const unreadable = loadFailure(env);
  assert.deepEqual([unreadable.file, unreadable.line, unreadable.message], ['machine.env', undefined, 'machine.env could not be read.']);
  // A settings folder that cannot be looked into (here a file) fails at its first file.
  assert.equal(loadFailure({ SF_CONFIG_DIR: join(dir, 'secrets.env') }).message, 'secrets.env could not be read.');
});

test('loadEnvFile: a line that says where the settings files are is refused in every file, without its value', async () => {
  for (const name of ['SF_ENV_FILE', 'SF_CONFIG_DIR', 'XDG_CONFIG_HOME', 'HOME']) {
    const words = `${name} says where the settings files are. Set it in the environment, not in a file.`;
    const { dir, env } = await settingsFolder(`env-file-location-${name}`, { 'secrets.env': 'SF_A=a\n', 'machine.env': `SF_B=b\nexport ${name}=/a-value\n`, 'own.env': `${name}=\n` });
    // A name that the environment has already is refused too.
    for (const [given, file] of [[env, 'machine.env'], [{ ...env, SF_ENV_FILE: join(dir, 'own.env') }, 'own.env']] as const) {
      const refused = loadFailure(given);
      assert.deepEqual([refused.file, refused.line, refused.message], [file, undefined, `${file}: ${words}`]);
    }
  }
});

test('loadEnvFile: of two failures the one in the earlier file is named; in one file a line that is not KEY=VALUE comes before a name that says where the files are, and of two such names the first line', async () => {
  const { dir, env } = await settingsFolder('env-file-order', { 'secrets.env': 'HOME=/h\nSF_ENV_FILE=/e\n', 'machine.env': 'not a line\n' });
  assert.equal(loadFailure(env).message, 'secrets.env: HOME says where the settings files are. Set it in the environment, not in a file.');
  await writeFile(join(dir, 'secrets.env'), 'HOME=/h\nnot a line\n');
  assert.equal(loadFailure(env).message, 'secrets.env: Not a KEY=VALUE line: line 2.');
  await writeFile(join(dir, 'secrets.env'), 'SF_A=a\n');
  assert.equal(loadFailure(env).message, 'machine.env: Not a KEY=VALUE line: line 1.');
});

const OLD_FILE_MESSAGE = 'auth.env is no longer read. Move its lines to secrets.env (tokens, passwords, keys, SF_NTFY_URL and the addresses of messages) and machine.env (every other setting) in the same folder, then delete it.';

test('loadEnvFile refuses a left auth.env before reading or setting anything', async () => {
  const { dir, env } = await settingsFolder('unmoved-settings', { 'secrets.env': 'SF_TOKEN=secret\n', 'auth.env': 'private text\n' });
  const old = join(dir, 'auth.env');
  const refused = (): void => {
    const { file, line, actionable, message } = loadFailure(env);
    assert.deepEqual([file, line, actionable, message], ['auth.env', undefined, true, OLD_FILE_MESSAGE]);
  };
  assert.deepEqual(envFilePaths(env), [join(dir, 'secrets.env'), join(dir, 'machine.env')]);
  refused();
  await chmod(old, 0o000);
  refused();
  await rm(old);
  await symlink(join(dir, 'nowhere'), old);
  refused();
  await rm(old);
  await mkdir(old);
  await writeFile(join(dir, 'machine.env'), 'another broken line\n');
  refused();
});

test('loadEnvFile skips the old file check with SF_ENV_FILE set or explicit paths', async () => {
  const { dir, env } = await settingsFolder('own-settings', { 'auth.env': 'SF_OLD=old\n', 'own.env': 'SF_OWN=own\n' });
  for (const [path, names] of [[join(dir, 'own.env'), ['SF_OWN']], [join(dir, 'auth.env'), ['SF_OLD']], ['', []]] as const) {
    assert.deepEqual(loadEnvFile({ ...env, SF_ENV_FILE: path }), names);
  }
  assert.deepEqual(loadEnvFile(env, [join(dir, 'own.env')]), ['SF_OWN']);
});

test('sf with a left auth.env gives the same instructions wherever the settings are loaded', async () => {
  const env = await newEnv('unmoved-settings-cli');
  await mkdir(env.config, { recursive: true });
  await writeFile(join(env.config, 'auth.env'), 'private text\n');
  for (const args of [['info'], ['serve'], ['guard', 'app'], ['workflow', 'validate', 'app'], ['update'], ['planner', 'setup', 'app']]) {
    const result = await runCli(env, args);
    assert.deepEqual([result.code, result.stdout, result.stderr], [1, '', `sf: ${OLD_FILE_MESSAGE}\n`], args.join(' '));
  }
  const waiting = await runCli(env, ['planner', 'waiting', 'app']);
  assert.deepEqual([waiting.code, waiting.stdout, waiting.stderr], [0, '', `sf planner waiting: ${OLD_FILE_MESSAGE}\n`]);
  const auto = await runCli(env, ['update', '--auto']);
  assert.deepEqual([auto.code, auto.stderr], [1, `sf: ${OLD_FILE_MESSAGE}\n`]);
});

test('sf with a line of machine.env that is not KEY=VALUE: names the line by its number and shows nothing of it', async () => {
  const env = await newEnv('info-broken-env-file');
  await mkdir(env.config, { recursive: true });
  await writeFile(join(env.config, 'machine.env'), '# the hosts\n\nSF_MODEL=m\nglpat-bare-secret\n');
  const refused = await runCli(env, ['info']);
  assert.deepEqual([refused.code, refused.stdout, refused.stderr], [1, '', 'sf: machine.env: Not a KEY=VALUE line: line 4.\n']);
});

test('sf info: works without sf serve, reads the env file and reports the state', async () => {
  // A real tunnel may run on this machine: point the health check at a closed port.
  const env = await newEnv('info', { SF_TUNNEL_HEALTH: '127.0.0.1:1' });
  await mkdir(env.config, { recursive: true });
  await writeFile(join(env.config, 'machine.env'), 'SF_MODEL=from-env-file\n');
  const shown = await runCli(env, ['info']);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /^version {7}software-factory \d+\.\d+\.\d+$/m);
  // The rows of the settings files, one for each path, in the order they are read.
  const envRows = (stdout: string): string[] => stdout.split('\n').filter((line) => line.startsWith('env file')).map((line) => line.replace(/^env file {6}/, ''));
  assert.deepEqual(envRows(shown.stdout), [`${env.config}/secrets.env (absent)`, `${env.config}/machine.env (read)`]);
  const own = await runCli({ ...env, extra: { ...env.extra, SF_ENV_FILE: join(env.config, 'machine.env') } }, ['info']);
  assert.deepEqual(envRows(own.stdout), [`${env.config}/machine.env (read)`]);
  const off = await runCli({ ...env, extra: { ...env.extra, SF_ENV_FILE: '' } }, ['info']);
  assert.deepEqual(envRows(off.stdout), ['off (SF_ENV_FILE is empty)']);
  assert.match(shown.stdout, /^model {9}from-env-file$/m);
  assert.match(shown.stdout, /^serve {9}not running \(npm run serve\)$/m);
  assert.match(shown.stdout, /^tunnel {8}not running \(npm run tunnel\)$/m);
  assert.match(shown.stdout, /^dashboard {5}no token yet/m);
  assert.match(shown.stdout, /^jobs: none$/m);
  // The MCP URL with <token> in the token's place (SF-099), never a value; with SF_PORT=0 and no sf
  // serve the port is not known yet.
  assert.match(shown.stdout, /^mcp {11}any free port \(SF_PORT=0\): sf mcp-url shows the URL while sf serve runs$/m);
  const fixed = await runCli({ ...env, extra: { ...env.extra, SF_PORT: '9123' } }, ['info']);
  assert.match(fixed.stdout, /^mcp {11}http:\/\/127\.0\.0\.1:9123\/mcp\/<token> \(planning tools, loopback only; the URL with the token: sf mcp-url\)$/m);
  assert.doesNotMatch(shown.stdout, /subscriptions|auth /);
  assert.equal((await runCli(env, ['info', 'extra'])).code, 2);
});

test('sf info: the gate level row (SF-092) after the gate row, whatever the gate: auto, full, or invalid with the message', async () => {
  for (const [name, extra, row] of [
    ['info-level-auto', {}, /^gate level {4}auto$/m],
    ['info-level-full', { SF_GATE_LEVEL: 'full' }, /^gate level {4}full$/m],
    ['info-level-invalid', { SF_GATE_LEVEL: 'light' }, /^gate level {4}invalid: SF_GATE_LEVEL must be auto or full, got "light"\.$/m],
  ] as const) {
    const env = await newEnv(name, { SF_TUNNEL_HEALTH: '127.0.0.1:1', ...extra });
    const shown = await runCli(env, ['info']);
    assert.equal(shown.code, 0, shown.stderr);
    assert.match(shown.stdout, row);
    // Right after the gate row, which stays as it was.
    assert.match(shown.stdout, /^gate {10}off \(SF_GATE=off\)\ngate level {4}/m);
  }
});
