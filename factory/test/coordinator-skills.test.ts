// The coordinator's skills (src/coordinator-skills.ts): Claude Code's skillOverrides in the
// coordinator workspace's checkout, .claude/settings.local.json, read on every view and never written;
// an unreadable file, a symlink or anything that is no file is the column's error, without a path.
// Everything in temp directories: a temp registry (SF_CONFIG_DIR) naming a temp Git checkout.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { coordinatorForClients, coordinatorSkills, coordinatorWorkspace } from '../src/coordinator-skills.js';
import { saveRegistry } from '../src/registry.js';

const INSTALLED = ['code-review', 'grilling', 'implement', 'tdd'];

// A registry whose workspace "sf" is a fresh Git checkout; env names it the coordinator's.
async function checkout(name: string): Promise<{ root: string; repo: string; env: NodeJS.ProcessEnv; settings: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), `sf-coordinator-${name}-`)));
  const repo = join(root, 'repo');
  await mkdir(repo);
  execFileSync('git', ['init', '-q', repo]);
  const config = join(root, 'config');
  await saveRegistry({ workspaces: { sf: { read_checkout: repo } } }, config);
  return { root, repo, env: { HOME: join(root, 'home'), SF_CONFIG_DIR: config, SF_COORDINATOR_WORKSPACE: 'sf' }, settings: join(repo, '.claude', 'settings.local.json') };
}

const statesOf = async (env: NodeJS.ProcessEnv): Promise<Record<string, string>> => (await coordinatorSkills(INSTALLED, env) as { skills: Record<string, string> }).skills;
const errorOf = async (env: NodeJS.ProcessEnv): Promise<{ code: string; message: string }> => (await coordinatorSkills(INSTALLED, env) as { error: { code: string; message: string } }).error;

test('the coordinator workspace: SF_COORDINATOR_WORKSPACE, software-factory by default', () => {
  assert.equal(coordinatorWorkspace({}), 'software-factory');
  assert.equal(coordinatorWorkspace({ SF_COORDINATOR_WORKSPACE: '' }), 'software-factory');
  assert.equal(coordinatorWorkspace({ SF_COORDINATOR_WORKSPACE: 'mine' }), 'mine');
});

test('no settings file and no .claude/: every skill on, and nothing is created', async () => {
  const { repo, env, settings } = await checkout('missing');
  const view = await coordinatorSkills(INSTALLED, env);
  assert.deepEqual(view, { workspace: 'sf', checkout: repo, settings, skills: { 'code-review': 'on', grilling: 'on', implement: 'on', tdd: 'on' } });
  assert.deepEqual(await readdir(repo), ['.git']);
  // The dashboard's form: no absolute path.
  assert.deepEqual(coordinatorForClients(view), { workspace: 'sf', skills: { 'code-review': 'on', grilling: 'on', implement: 'on', tdd: 'on' } });
});

test('the state of each installed skill is its override\'s, on without one or for a value of another kind; an override of a name not installed is not shown; the file stays as it is', async () => {
  const { env, settings } = await checkout('states');
  await mkdir(join(settings, '..'));
  const text = JSON.stringify({
    permissions: { allow: ['Bash(npm test)'] },
    skillOverrides: { 'plugin:thing': 'off', grilling: 'name-only', legacy: 'off', implement: 'user-invocable-only', tdd: 'off', 'code-review': 5 },
  });
  await writeFile(settings, text);
  assert.deepEqual(await statesOf(env), { 'code-review': 'on', grilling: 'name-only', implement: 'user-invocable-only', tdd: 'off' });
  assert.equal(await readFile(settings, 'utf8'), text);
  // A change of the file shows at the next read, a large one too.
  await writeFile(settings, JSON.stringify({ notes: 'x'.repeat(3 * 1024 * 1024), skillOverrides: { grilling: 'off' } }));
  assert.deepEqual(await statesOf(env), { 'code-review': 'on', grilling: 'off', implement: 'on', tdd: 'on' });
});

test('a file that is not JSON, an array, or a skillOverrides that is not an object: the error says that it is not read, without a path or the file\'s text', async () => {
  const { env, settings } = await checkout('unreadable');
  await mkdir(join(settings, '..'));
  for (const text of ['{ "permissions": ', '[1, 2]', 'null', '"x"', 'secret-value', '{ "skillOverrides": 5 }', '{ "skillOverrides": ["tdd"] }']) {
    await writeFile(settings, text);
    const { code, message } = await errorOf(env);
    assert.equal(code, 'coordinator_settings_unreadable', text);
    assert.match(message, /^the sf checkout's \.claude\/settings\.local\.json is not read: /);
    assert.doesNotMatch(message, new RegExp(`${settings}|secret-value`));
  }
});

test('a file the system will not let it read: the column\'s error (no path), never a failed view', async (t) => {
  if (process.getuid?.() === 0) {
    t.skip('root reads whatever the modes say');
    return;
  }
  const { repo, env, settings } = await checkout('modes');
  await mkdir(join(repo, '.claude'));
  await writeFile(settings, '{ "skillOverrides": { "tdd": "off" } }');
  await chmod(settings, 0o000);
  try {
    assert.deepEqual(await errorOf(env), { code: 'coordinator_settings_unreadable', message: 'the sf checkout\'s .claude/settings.local.json could not be read (EACCES).' });
  } finally {
    await chmod(settings, 0o600);
  }
});

test('a symlinked settings file or .claude/, a .claude that is a file, a settings file that is a folder or a pipe: not read, without waiting for a writer', async () => {
  const { root, repo, env } = await checkout('symlink');
  const outside = join(root, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'settings.local.json'), '{}\n');
  await symlink(outside, join(repo, '.claude'));
  const unsafe = (why: string): { code: string; message: string } => ({ code: 'coordinator_settings_unsafe', message: `the sf checkout's .claude/settings.local.json is not read: ${why}.` });
  assert.equal((await errorOf(env)).code, 'coordinator_settings_unsafe');

  const other = await checkout('symlink-file');
  await mkdir(join(other.repo, '.claude'));
  await symlink(join(outside, 'settings.local.json'), other.settings);
  assert.deepEqual(await errorOf(other.env), unsafe('a symlink is on its path (ELOOP)'));

  const file = await checkout('claude-file');
  await writeFile(join(file.repo, '.claude'), 'x');
  assert.equal((await errorOf(file.env)).code, 'coordinator_settings_unsafe');

  const folder = await checkout('folder');
  await mkdir(folder.settings, { recursive: true });
  assert.deepEqual(await errorOf(folder.env), unsafe('it is not a file'));

  const pipe = await checkout('pipe');
  await mkdir(join(pipe.repo, '.claude'));
  execFileSync('mkfifo', [pipe.settings]);
  assert.deepEqual(await errorOf(pipe.env), unsafe('it is not a file'));
});

test('an unknown coordinator workspace is no_coordinator_workspace; one whose checkout is gone has the registry\'s error', async () => {
  const { root, env } = await checkout('unknown');
  assert.deepEqual(await errorOf({ ...env, SF_COORDINATOR_WORKSPACE: 'other' }), { code: 'no_coordinator_workspace', message: 'No coordinator workspace (SF_COORDINATOR_WORKSPACE): "other" is not registered.' });
  const config = join(root, 'config-gone');
  await saveRegistry({ workspaces: { sf: { read_checkout: join(root, 'gone') } } }, config);
  assert.equal((await errorOf({ ...env, SF_CONFIG_DIR: config })).code, 'workspace_invalid');
});
