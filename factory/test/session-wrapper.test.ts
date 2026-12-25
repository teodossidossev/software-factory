// The Implementer's Claude Code inside bubblewrap (SF-181): the wrapper's arguments for a fixed set
// of denials and paths, a session's query spawned through the fake bwrap with its command, argv, cwd
// and environment unchanged, a missing or failing bwrap ending the turn with sandbox_unavailable and
// never an unwrapped Claude Code, and, where the real bubblewrap starts, what a command inside the
// real wrapper may write.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sandboxSettings } from '../src/config.js';
import { findBwrap } from '../src/gate.js';
import { within } from '../src/test-command.js';
import type { PathDenials, SandboxDenials } from '../src/sandbox-denials.js';
import { SANDBOX_RESTARTS, type SandboxRestart, startedCommand } from '../src/sandbox-restart.js';
import { type FinishedTurn, type IdleOutcome, ImplementerSession, type SessionOptions } from '../src/session.js';
import { skillsSnapshot, syncSkills } from '../src/skills.js';
import { BWRAP_MISSING, CLAUDE_WRITTEN, claudeExecutable, implementerWrapper, prepareClaudeState, type WrapperPaths } from '../src/session-wrapper.js';
import { bwrapLog, FAKE, fakeBwrapBin, fakeLog, newEnv, script, temp, useFakeBwrap } from './support/harness.js';

// A fake home with Claude Code's state, a native install under ~/.local/share/claude, ~/.ssh, the
// user's own skills (~/.claude/skills/mine, ~/.agents/skills/theirs), a worktree with a .git file, a
// .env and a .claude folder, and a skills snapshot's folder (snapshot: implement/SKILL.md and
// tdd/SKILL.md), of which the paths bind implement alone; every path real.
async function fixture(name: string): Promise<{ root: string; paths: WrapperPaths; denials: SandboxDenials; snapshot: string }> {
  const root = join(await realpath(temp), name);
  const home = join(root, 'home');
  const claudeDir = join(home, '.claude');
  const worktree = join(root, 'worktree');
  const sessionTmp = join(root, 'tmp', 'sf-claude-1-x');
  const executable = join(home, '.local', 'share', 'claude', 'versions', '9.9.9');
  const skills = join(root, 'state', 'skills.d', 'one');
  for (const dir of [
    join(home, '.ssh'), claudeDir, join(claudeDir, 'backups'), join(claudeDir, 'skills', 'mine'), join(home, '.agents', 'skills', 'theirs'), join(worktree, '.claude'), sessionTmp,
    dirname(executable), join(skills, 'implement'), join(skills, 'tdd'),
  ]) {
    await mkdir(dir, { recursive: true });
  }
  await prepareClaudeState(claudeDir, join(home, '.claude.json'));
  for (const [path, text] of [
    [join(home, '.ssh', 'id_ed25519'), 'key'], [join(home, '.claude.json'), '{}'], [join(claudeDir, '.credentials.json'), '{}'], [join(claudeDir, 'settings.json'), '{}'],
    [join(worktree, '.git'), 'gitdir: /nowhere\n'], [join(worktree, '.env'), 'SECRET=1\n'], [executable, '#!/bin/sh\n'],
    [join(skills, 'implement', 'SKILL.md'), 'the factory\'s implement\n'], [join(skills, 'tdd', 'SKILL.md'), 'tdd\n'], [join(claudeDir, 'skills', 'mine', 'SKILL.md'), 'mine\n'],
    [join(home, '.agents', 'skills', 'theirs', 'SKILL.md'), 'theirs\n'],
  ] as const) {
    await writeFile(path, text);
  }
  const share = join(home, '.local', 'share');
  const denials: SandboxDenials = {
    // As pathDenials builds them for a job: the credentials, the global config, the home's other
    // entries (~/.local/share, ~/.agents, Claude Code's own entries), the worktree's .env.
    denyRead: [
      join(home, '.ssh'), join(claudeDir, '.credentials.json'), join(home, '.claude.json'), share, join(home, '.agents'), join(claudeDir, 'projects'), join(claudeDir, 'backups'),
      join(claudeDir, 'skills'), join(claudeDir, 'settings.json'), join(worktree, '.env'),
    ],
    denyWrite: [join(home, '.ssh'), join(claudeDir, '.credentials.json'), join(home, '.claude.json'), join(claudeDir, 'settings.json'), join(worktree, '.git'), join(worktree, '.claude')],
  };
  return { root, paths: { worktree, sessionTmp, home, claudeDir, globalConfig: join(home, '.claude.json'), skills: [join(skills, 'implement')], executable }, denials, snapshot: skills };
}

// The wrapper's skills mounts: an empty tmpfs on mount, each folder read-only at mount/<its name>, the tmpfs read-only.
const skillsMounts = (mount: string, folders: string[]): string[] => [
  '--tmpfs', mount, ...folders.flatMap((folder) => ['--ro-bind', folder, join(mount, folder.split('/').at(-1)!)]), '--remount-ro', mount,
];

test('the wrapper\'s arguments: the read-only root, the hidden entries but the CLI\'s own, the installation, the read-write binds, the fix-up pass, then .git, the agent configuration and the user settings read-only again, and last the Implementer\'s skills read-only in <config dir>/skills', async () => {
  const { paths, denials, snapshot } = await fixture('wrapper-args');
  const { home, claudeDir, worktree, sessionTmp, executable } = paths;
  const nodePrefix = dirname(dirname(realpathSync(process.execPath)));
  const native = join(home, '.local', 'share', 'claude');
  const written = CLAUDE_WRITTEN.map((name) => join(claudeDir, name));
  // A denial under /tmp (the test's files usually are) is hidden by the private /tmp already.
  const hide = (mount: string[]): string[] => (within(mount.at(-1)!, '/tmp') ? [] : mount);
  assert.deepEqual(implementerWrapper(denials, paths), [
    '--die-with-parent', '--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
    // Hidden: neither the credentials nor the global config nor the projects folder, which the CLI needs.
    ...hide(['--tmpfs', join(home, '.ssh')]), ...hide(['--tmpfs', join(home, '.local', 'share')]), ...hide(['--tmpfs', join(home, '.agents')]),
    ...hide(['--tmpfs', join(claudeDir, 'backups')]), ...hide(['--tmpfs', join(claudeDir, 'skills')]),
    ...hide(['--ro-bind', '/dev/null', join(claudeDir, 'settings.json')]), ...hide(['--ro-bind', '/dev/null', join(worktree, '.env')]),
    // The installation read-only: the executable, its folder, the native installer's folder, node's prefix.
    '--ro-bind', executable, executable, '--ro-bind', dirname(executable), dirname(executable), '--ro-bind', native, native, '--ro-bind', nodePrefix, nodePrefix,
    // Read-write: the worktree, the session's tmp, the state folders, the credentials, the global config.
    '--bind', worktree, worktree, '--bind', sessionTmp, sessionTmp, ...written.flatMap((dir) => ['--bind', dir, dir]),
    '--bind', join(claudeDir, '.credentials.json'), join(claudeDir, '.credentials.json'), '--bind', join(home, '.claude.json'), join(home, '.claude.json'),
    // The fix-up pass: the worktree's .env hidden again.
    '--ro-bind', '/dev/null', join(worktree, '.env'),
    // Read-only again: the worktree's .git and .claude, then the user settings.
    '--ro-bind', join(worktree, '.git'), join(worktree, '.git'), '--ro-bind', join(worktree, '.claude'), join(worktree, '.claude'),
    '--ro-bind', join(claudeDir, 'settings.json'), join(claudeDir, 'settings.json'),
    // Last, over the tmpfs that hid the user's skills: an empty one with the chosen skill of the snapshot, read-only.
    '--tmpfs', join(claudeDir, 'skills'), '--ro-bind', join(snapshot, 'implement'), join(claudeDir, 'skills', 'implement'), '--remount-ro', join(claudeDir, 'skills'),
  ]);
});

test('a denied folder that holds the worktree (SF-336, the state directory): hidden whole before the binds, the worktree bound back read-write over it, its .env hidden again after; the CLI\'s binds unchanged', async () => {
  const { paths, denials } = await fixture('wrapper-holder');
  // Outside /tmp, which the private /tmp hides already.
  const state = await realpath(await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.sf336-state-')));
  try {
    const worktree = join(state, 'worktrees', 'app', 'A-1');
    await mkdir(worktree, { recursive: true });
    await writeFile(join(worktree, '.env'), 'SECRET=1\n');
    const held: SandboxDenials = { denyRead: [...denials.denyRead, join(worktree, '.env'), state], denyWrite: denials.denyWrite, allowRead: [worktree], allowWrite: [worktree] };
    const args = implementerWrapper(held, { ...paths, worktree }).join(' ');
    const bind = args.indexOf(`--bind ${worktree} ${worktree}`);
    assert.ok(args.indexOf(`--tmpfs ${state} `) >= 0 && args.indexOf(`--tmpfs ${state} `) < bind, args);
    assert.ok(args.lastIndexOf(`--ro-bind /dev/null ${join(worktree, '.env')}`) > bind, args);
    // The CLI's own binds are those of a worktree outside a hidden folder.
    const binds = (list: string[], own: string): string[] => list.flatMap((arg, index) => (arg === '--bind' || arg === '--ro-bind' ? [`${arg} ${list[index + 1]}`] : []))
      .filter((each) => !each.includes(own) && !each.startsWith('--ro-bind /dev/null'));
    assert.deepEqual(binds(implementerWrapper(held, { ...paths, worktree }), worktree), binds(implementerWrapper(denials, paths), paths.worktree));
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test('the skills binds: in <config dir>/skills when it is a folder, made by prepareClaudeState when missing, in the real path of a link; the snapshot\'s link resolved; only the chosen skills; none through a dangling link', async () => {
  const { root, paths, denials, snapshot } = await fixture('wrapper-skills');
  const implement = [join(snapshot, 'implement')];
  const last = (args: string[], count = implement.length): string[] => args.slice(-(4 + 3 * count));
  // A folder (the user's links live in it).
  assert.deepEqual(last(implementerWrapper(denials, paths)), skillsMounts(join(paths.claudeDir, 'skills'), implement));
  // Missing: made empty first, so bwrap has its mount point.
  const fresh = join(root, 'fresh', '.claude');
  await prepareClaudeState(fresh, join(root, 'fresh', '.claude.json'));
  assert.ok((await stat(join(fresh, 'skills'))).isDirectory());
  assert.deepEqual(last(implementerWrapper(denials, { ...paths, claudeDir: fresh })), skillsMounts(join(fresh, 'skills'), implement));
  // A link (to ~/.agents/skills, which the home's tmpfs hides): in its real path, the path the CLI reaches.
  const linked = join(root, 'linked', '.claude');
  await mkdir(linked, { recursive: true });
  await symlink(join(paths.home, '.agents', 'skills'), join(linked, 'skills'));
  await prepareClaudeState(linked, join(root, 'linked', '.claude.json'));
  assert.deepEqual(last(implementerWrapper(denials, { ...paths, claudeDir: linked })), skillsMounts(join(paths.home, '.agents', 'skills'), implement));
  // The snapshot is a link to its current folder: the folder is bound, so a later swap leaves this session's as it is.
  const link = join(root, 'state', 'skills');
  await mkdir(dirname(link), { recursive: true });
  await symlink(snapshot, link);
  assert.deepEqual(last(implementerWrapper(denials, { ...paths, skills: [join(link, 'implement')] })), skillsMounts(join(paths.claudeDir, 'skills'), implement));
  // The Implementer with [tdd] only: tdd alone is bound, implement is not.
  const tdd = implementerWrapper(denials, { ...paths, skills: [join(link, 'tdd')] });
  assert.deepEqual(last(tdd), skillsMounts(join(paths.claudeDir, 'skills'), [join(snapshot, 'tdd')]));
  assert.ok(!tdd.includes(join(snapshot, 'implement')));
  // No skills, or none of them in the snapshot: the empty, read-only tmpfs alone, so no skill of the user's is seen.
  assert.deepEqual(last(implementerWrapper(denials, { ...paths, skills: [] }), 0), skillsMounts(join(paths.claudeDir, 'skills'), []));
  assert.deepEqual(last(implementerWrapper(denials, { ...paths, skills: [join(root, 'none', 'implement')] }), 0), skillsMounts(join(paths.claudeDir, 'skills'), []));
  // A dangling link (prepareClaudeState leaves it): no mount there, the job shows skill_missing.
  const dangling = join(root, 'dangling', '.claude');
  await mkdir(dangling, { recursive: true });
  await symlink(join(root, 'nowhere'), join(dangling, 'skills'));
  await prepareClaudeState(dangling, join(root, 'dangling', '.claude.json'));
  assert.ok(!implementerWrapper(denials, { ...paths, claudeDir: dangling }).includes(join(snapshot, 'implement')));
});

test('the private /tmp (SF-185): --tmpfs /tmp after the read-only root and before every bind of a path under /tmp; a denial under /tmp is not mounted, but one inside the session\'s tmp is hidden again on top of its bind; one outside /tmp is hidden', async () => {
  const { paths } = await fixture('wrapper-private-tmp');
  // The session's tmp under /tmp, as the factory makes it; mountPoint resolves a missing one as is.
  const sessionTmp = '/tmp/sf-claude-185-x';
  const inside = join(paths.sessionTmp, 'denied');
  await mkdir(inside);
  const args = implementerWrapper({ denyRead: ['/etc', '/tmp/sf-185-other'], denyWrite: [] }, { ...paths, sessionTmp });
  const tmpfs = args.findIndex((arg, index) => arg === '/tmp' && args[index - 1] === '--tmpfs');
  assert.deepEqual(args.slice(0, tmpfs + 1), ['--die-with-parent', '--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp']);
  // /tmp's tmpfs once, and before every --bind or --ro-bind of a path under /tmp.
  assert.deepEqual(args.flatMap((arg, index) => (arg === '/tmp' ? [args[index - 1]] : [])), ['--tmpfs']);
  const bindsUnderTmp = args.flatMap((arg, index) => ((arg === '--bind' || arg === '--ro-bind') && within(args[index + 2]!, '/tmp') ? [index] : []));
  assert.ok(bindsUnderTmp.includes(args.indexOf(sessionTmp) - 1), args.join(' '));
  assert.ok(bindsUnderTmp.every((index) => index > tmpfs), args.join(' '));
  assert.ok(!args.includes('/tmp/sf-185-other'), args.join(' '));
  assert.ok(args.join(' ').includes('--tmpfs /etc'), args.join(' '));
  // The fixture's own session tmp, when under /tmp: a denial inside it is hidden again after its bind.
  const own = implementerWrapper({ denyRead: [inside], denyWrite: [] }, paths);
  assert.ok(own.lastIndexOf(inside) > own.indexOf(paths.sessionTmp), own.join(' '));
  assert.equal(own[own.lastIndexOf(inside) - 1], '--tmpfs');
});

test('the wrapper never binds the Git directory or a denied path read-write, and never shows ~/.ssh again', async () => {
  const { paths, denials } = await fixture('wrapper-never');
  const args = implementerWrapper(denials, paths);
  const writable = args.flatMap((arg, index) => (arg === '--bind' ? [args[index + 2]!] : []));
  assert.ok(!writable.includes(join(paths.worktree, '.git')), JSON.stringify(writable));
  assert.ok(!writable.includes(join(paths.claudeDir, 'settings.json')));
  assert.ok(!writable.some((path) => path === paths.home || path === paths.claudeDir || path === '/'));
  // A denial that holds the worktree (its bind comes back in the fix-up pass): .git is still read-only last.
  const git = join(paths.worktree, '.git');
  const held = implementerWrapper({ ...denials, denyRead: [...denials.denyRead, dirname(paths.worktree)] }, paths);
  const lastBind = held.lastIndexOf(paths.worktree) - 2;
  assert.equal(held[lastBind], '--bind');
  assert.ok(held.slice(lastBind).join(' ').includes(`--ro-bind ${git} ${git}`), held.join(' '));
  // ~/.ssh is named once: by the tmpfs that hides it; under /tmp not at all (the private /tmp hides it).
  const ssh = join(paths.home, '.ssh');
  assert.deepEqual(args.flatMap((arg, index) => (arg === ssh ? [args[index - 1]] : [])), within(ssh, '/tmp') ? [] : ['--tmpfs']);
});

test('prepareClaudeState: the state folders, and the credentials and global config as {} (mode 0600) when missing; existing ones stay as they are; the wrapper binds both read-write', async () => {
  const root = join(await realpath(temp), 'wrapper-prepare');
  const claudeDir = join(root, 'home', '.claude');
  const globalConfig = join(root, 'home', '.claude.json');
  await mkdir(join(root, 'home'), { recursive: true });
  await prepareClaudeState(claudeDir, globalConfig);
  for (const name of CLAUDE_WRITTEN) {
    assert.ok(existsSync(join(claudeDir, name)), name);
  }
  for (const file of [join(claudeDir, '.credentials.json'), globalConfig]) {
    assert.equal(await readFile(file, 'utf8'), '{}');
    assert.equal((await stat(file)).mode & 0o777, 0o600, file);
  }
  await writeFile(globalConfig, '{"numStartups":3}');
  await prepareClaudeState(claudeDir, globalConfig);
  assert.equal(await readFile(globalConfig, 'utf8'), '{"numStartups":3}');
  const args = implementerWrapper({ denyRead: [], denyWrite: [] }, {
    worktree: root, sessionTmp: root, home: join(root, 'home'), claudeDir, globalConfig, skills: [join(root, 'skills', 'implement')], executable: '/bin/sh',
  }).join(' ');
  for (const file of [join(claudeDir, '.credentials.json'), globalConfig]) {
    assert.ok(args.includes(`--bind ${file} ${file}`), args);
  }
});

test('claudeExecutable: the script after node, else the command', () => {
  assert.equal(claudeExecutable({ command: 'node', args: ['/opt/claude/cli.js', '--verbose'] }), '/opt/claude/cli.js');
  assert.equal(claudeExecutable({ command: '/home/u/.local/bin/claude', args: ['--verbose'] }), '/home/u/.local/bin/claude');
});

// The skills of the turns here, and their folders in the snapshot of a state directory, as a job's session gets them.
const CHOSEN = ['implement', 'tdd', 'code-review', 'grilling'];
const chosenIn = (state: string) => async (): Promise<string[]> => CHOSEN.map((name) => join(skillsSnapshot(state), name));

// Runs one Implementer turn with the sandbox on, HOME the test's and the skills snapshot of its
// state directory (synced from the harness's fake source); resolves with its outcome.
// restarts: the session's sandboxRestarted hook collects into it (else it has none). bound: whether the
// session is given the skills.
async function oneTurn(env: Awaited<ReturnType<typeof newEnv>>, path: string, seen: string[] = [], configDir?: string, pathDenials?: SessionOptions['pathDenials'], restarts?: SandboxRestart[], bound = true): Promise<IdleOutcome> {
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  Object.assign(process.env, { HOME: env.home, PATH: path });
  if (configDir !== undefined) {
    process.env.CLAUDE_CONFIG_DIR = configDir;
  }
  try {
    await syncSkills(env.state, process.env, { implement: CHOSEN });
    return await new Promise<IdleOutcome>((resolve) => {
      new ImplementerSession({ cwd: join(env.home, 'work'), maxTurns: 3, claudePath: FAKE, sandbox: sandboxSettings({}), ...(bound ? { skills: chosenIn(env.state) } : {}), pathDenials }, {
        message: async (message) => void seen.push('subtype' in message ? `${message.type}/${message.subtype}` : message.type),
        prompt: async () => undefined, idle: async (outcome) => resolve(outcome),
        ...(restarts === undefined ? {} : { sandboxRestarted: async (restart: SandboxRestart) => void restarts.push(restart) }),
      }).send('go', []);
    });
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

test('spawnClaudeCodeProcess: the command, its argv, cwd and environment reach Claude Code unchanged, after the wrapper and "--" in the fake bwrap', async () => {
  const env = await newEnv('wrapper-spawn');
  await mkdir(join(env.home, 'work'), { recursive: true });
  await script(env, [{}]);
  useFakeBwrap();
  const outcome = await oneTurn(env, process.env.PATH!);
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  const [run] = await bwrapLog(env, { implementer: true });
  const [logged] = await fakeLog(env);
  const cut = run!.argv.indexOf('--');
  // The SDK starts the fake (a script) with node: its argv after it is the CLI's whole argv; SF-448:
  // all after the shell that writes the start line.
  assert.deepEqual(run!.argv.slice(cut + 1), startedCommand(run!.argv[cut + 4]!, ['node', FAKE, ...logged!.argv]));
  assert.deepEqual(run!.argv.slice(cut - 2, cut), ['--chdir', join(env.home, 'work')]);
  assert.equal(logged!.cwd, join(env.home, 'work'));
  assert.ok(logged!.env.includes('CLAUDE_CODE_TMPDIR') && logged!.env.includes('HOME'), JSON.stringify(logged!.env));
  assert.deepEqual(run!.argv.slice(0, 2), ['--die-with-parent', '--unshare-pid']);
  // Claude Code's state folders, its credentials and its global config were made before the wrapper started.
  for (const path of [...CLAUDE_WRITTEN.map((name) => join(env.home, '.claude', name)), join(env.home, '.claude', '.credentials.json'), join(env.home, '.claude.json')]) {
    assert.ok(existsSync(path), path);
  }
  // The skills the session was given in the snapshot's current folder (the link resolved), read-only in
  // ~/.claude/skills, the last mounts before the chdir.
  const snapshot = realpathSync(skillsSnapshot(env.state));
  assert.ok(within(snapshot, join(env.state, 'skills.d')) && existsSync(join(snapshot, 'implement', 'SKILL.md')), snapshot);
  const chosen = CHOSEN.map((name) => join(snapshot, name));
  assert.deepEqual(run!.argv.slice(cut - 18, cut - 2), skillsMounts(join(env.home, '.claude', 'skills'), chosen));
});

test('with CLAUDE_CONFIG_DIR set, the skills snapshot is bound read-only on <CLAUDE_CONFIG_DIR>/skills', async () => {
  const env = await newEnv('wrapper-config-dir');
  await mkdir(join(env.home, 'work'), { recursive: true });
  await script(env, [{}]);
  useFakeBwrap();
  const configDir = join(env.home, 'claude-config');
  const outcome = await oneTurn(env, process.env.PATH!, [], configDir);
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  const [run] = await bwrapLog(env, { implementer: true });
  const cut = run!.argv.indexOf('--');
  const chosen = CHOSEN.map((name) => join(realpathSync(skillsSnapshot(env.state)), name));
  assert.deepEqual(run!.argv.slice(cut - 18, cut - 2), skillsMounts(join(configDir, 'skills'), chosen));
  assert.ok(existsSync(join(configDir, 'skills')));
});

test('a session that is given no skills binds none, whatever the snapshot holds', async () => {
  const env = await newEnv('wrapper-no-skills');
  await mkdir(join(env.home, 'work'), { recursive: true });
  await script(env, [{}]);
  useFakeBwrap();
  const configDir = join(env.home, 'claude-config');
  const outcome = await oneTurn(env, process.env.PATH!, [], configDir, undefined, undefined, false);
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.ok(existsSync(join(skillsSnapshot(env.state), 'implement', 'SKILL.md')));
  const [run] = await bwrapLog(env, { implementer: true });
  const none = skillsMounts(join(configDir, 'skills'), []);
  const cut = run!.argv.indexOf('--') - 2;
  assert.deepEqual(run!.argv.slice(cut - none.length, cut), none);
});

test('no bwrap on PATH: the turn ends with sandbox_unavailable and its message, and Claude Code never starts', async () => {
  const env = await newEnv('wrapper-missing');
  await mkdir(join(env.home, 'work'), { recursive: true });
  await mkdir(join(env.home, 'empty-bin'));
  await script(env, [{}]);
  const outcome = await oneTurn(env, join(env.home, 'empty-bin'));
  assert.deepEqual(outcome.ok ? outcome : { code: outcome.code, message: outcome.message }, { code: 'sandbox_unavailable', message: BWRAP_MISSING });
  assert.equal(existsSync(join(env.home, 'fake-claude.log')), false);
});

test('a bwrap that exits 1 before Claude Code answers: the turn ends with sandbox_unavailable and bwrap\'s first error line, redacted, and Claude Code never starts', async () => {
  const env = await newEnv('wrapper-fails');
  await mkdir(join(env.home, 'work'), { recursive: true });
  const bin = join(env.home, 'failing-bin');
  await mkdir(bin);
  // Its first line names a value of the factory's environment, which the message must not show.
  await writeFile(join(bin, 'bwrap'), '#!/bin/sh\necho "bwrap: Can\'t mount tmpfs on /x/wrapper-secret-1234: Operation not permitted" >&2\necho "second line" >&2\nexit 1\n');
  await chmod(join(bin, 'bwrap'), 0o755);
  await script(env, [{}]);
  process.env.SF_TEST_WRAPPER_SECRET_VALUE = 'wrapper-secret-1234';
  try {
    const outcome = await oneTurn(env, `${bin}:${process.env.PATH ?? ''}`);
    assert.equal(outcome.ok, false);
    assert.deepEqual(outcome.ok ? undefined : [outcome.code, outcome.message], ['sandbox_unavailable', 'bwrap: Can\'t mount tmpfs on /x/[redacted:SF_TEST_WRAPPER_SECRET_VALUE]: Operation not permitted']);
  } finally {
    delete process.env.SF_TEST_WRAPPER_SECRET_VALUE;
  }
  assert.equal(existsSync(join(env.home, 'fake-claude.log')), false);
});

test('a bwrap that exits 1 after Claude Code\'s init but before its result: the turn still ends with sandbox_unavailable and bwrap\'s first error line', async () => {
  const env = await newEnv('wrapper-fails-after-init');
  await mkdir(join(env.home, 'work'), { recursive: true });
  const bin = join(env.home, 'cut-bin');
  await mkdir(bin);
  // The fake Claude Code runs, but its output is cut after its system/init line: then it is killed,
  // bwrap's error line follows and bwrap exits 1, as a wrapper that dies under a running Claude Code.
  await writeFile(join(bin, 'bwrap'), [
    `#!${process.execPath}`,
    "import { spawn } from 'node:child_process';",
    "import { createInterface } from 'node:readline';",
    "const argv = process.argv.slice(process.argv.indexOf('--') + 1);",
    "const child = spawn(argv[0], argv.slice(1), { stdio: ['inherit', 'pipe', 'inherit'] });",
    'for await (const line of createInterface({ input: child.stdout })) {',
    "  process.stdout.write(`${line}\\n`);",
    '  if (/"subtype":"init"/.test(line)) {',
    "    child.kill('SIGKILL');",
    "    process.stderr.write('bwrap: the wrapper went away\\n', () => process.exit(1));",
    '    break;',
    '  }',
    '}',
    '',
  ].join('\n'));
  await chmod(join(bin, 'bwrap'), 0o755);
  await script(env, [{}]);
  const seen: string[] = [];
  const outcome = await oneTurn(env, `${bin}:${process.env.PATH ?? ''}`, seen);
  assert.ok(seen.includes('system/init') && !seen.includes('result/success'), JSON.stringify(seen));
  assert.deepEqual(outcome.ok ? outcome : [outcome.code, outcome.message], ['sandbox_unavailable', 'bwrap: the wrapper went away']);
});

// SF-448: a bwrap (bin/bwrap) that fails its first `fails` starts as bwrap does on a hidden entry
// gone since the denials listed it, naming the entry the last denials built (the file vanished-entry,
// which build writes), then runs as the harness's fake bwrap; and the session's path denials, each
// build listing a new entry that is gone (~/.gone <n>, a space in its name), counted.
async function vanishingStarts(env: Awaited<ReturnType<typeof newEnv>>, fails: number, wording = "Can't mkdir"): Promise<{ bin: string; builds: () => number; pathDenials: NonNullable<SessionOptions['pathDenials']> }> {
  const bin = join(env.home, 'vanishing-bin');
  await mkdir(bin);
  const counter = join(env.home, 'bwrap-fails');
  await writeFile(counter, `${fails}\n`);
  await writeFile(join(bin, 'bwrap'), [
    '#!/bin/sh',
    `left=$(cat '${counter}')`,
    'if [ "$left" -gt 0 ]; then',
    `  echo $((left - 1)) > '${counter}'`,
    `  printf "bwrap: ${wording} %s: Read-only file system\\n" "$(cat '${join(env.home, 'vanished-entry')}')" >&2`,
    '  exit 1',
    'fi',
    `exec '${join(fakeBwrapBin, 'bwrap')}' "$@"`,
    '',
  ].join('\n'));
  await chmod(join(bin, 'bwrap'), 0o755);
  let built = 0;
  const pathDenials = async (): Promise<PathDenials> => {
    built += 1;
    const entry = join(env.home, `.gone ${built}`);
    await writeFile(join(env.home, 'vanished-entry'), entry);
    return { tools: [], sandbox: { denyRead: [entry], denyWrite: [] }, claudeTmp: { denyRead: [], allowRead: [], allowWrite: [] }, kept: [], hooks: undefined };
  };
  return { bin, builds: () => built, pathDenials };
}

// The lines of console.error a test caught that name a vanished entry.
const restartLines = (calls: ReadonlyArray<{ arguments: unknown[] }>): string[] => calls.map((call) => String(call.arguments[0])).filter((line) => line.includes('vanished'));

test('SF-448: a wrapper whose first start fails on a denied entry gone since starts again with its denials built anew and succeeds; one line in the job\'s log names the entry', async (t) => {
  const env = await newEnv('wrapper-vanished-once');
  await mkdir(join(env.home, 'work'), { recursive: true });
  await script(env, [{}]);
  const { bin, builds, pathDenials } = await vanishingStarts(env, 1, "Can't create file at");
  const logged = t.mock.method(console, 'error', () => undefined);
  const restarts: SandboxRestart[] = [];
  const outcome = await oneTurn(env, `${bin}:${process.env.PATH ?? ''}`, [], undefined, pathDenials, restarts);
  logged.mock.restore();
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  // Built twice: the second start runs under denials that no longer list the first entry.
  assert.equal(builds(), 2);
  assert.equal((await fakeLog(env)).length, 1);
  // The restart goes to the session's hook (the job's log), not to stderr.
  assert.deepEqual(restarts, [{ what: "The Implementer's sandbox", entry: '~/.gone 1', restart: 1, of: SANDBOX_RESTARTS }]);
  assert.deepEqual(restartLines(logged.mock.calls), []);
  // Without the hook, its line goes to stderr.
  const bare = await newEnv('wrapper-vanished-once-bare');
  await mkdir(join(bare.home, 'work'), { recursive: true });
  await script(bare, [{}]);
  const again = await vanishingStarts(bare, 1, "Can't create file at");
  const stderr = t.mock.method(console, 'error', () => undefined);
  assert.equal((await oneTurn(bare, `${again.bin}:${process.env.PATH ?? ''}`, [], undefined, again.pathDenials)).ok, true);
  stderr.mock.restore();
  assert.deepEqual(restartLines(stderr.mock.calls), [`The Implementer's sandbox did not start: "~/.gone 1", a denied entry, vanished before bwrap could hide it; its denials are built again and it starts again (restart 1 of ${SANDBOX_RESTARTS}).`]);
});

test('SF-448: a wrapper that fails on a vanished entry three times in a row ends with sandbox_unavailable and bwrap\'s line, as today, after two restarts; Claude Code never starts', async (t) => {
  const env = await newEnv('wrapper-vanished-always');
  await mkdir(join(env.home, 'work'), { recursive: true });
  await script(env, [{}]);
  const { bin, builds, pathDenials } = await vanishingStarts(env, 3);
  const logged = t.mock.method(console, 'error', () => undefined);
  const restarts: SandboxRestart[] = [];
  const outcome = await oneTurn(env, `${bin}:${process.env.PATH ?? ''}`, [], undefined, pathDenials, restarts);
  logged.mock.restore();
  assert.deepEqual(restarts.map((restart) => [restart.entry, restart.restart]), [['~/.gone 1', 1], ['~/.gone 2', 2]]);
  // The message as today: bwrap's line (its temporary root redacted where an environment value names it).
  assert.ok(!outcome.ok && outcome.code === 'sandbox_unavailable' && outcome.message.startsWith("bwrap: Can't mkdir ") && outcome.message.endsWith('/home/.gone 3: Read-only file system'), JSON.stringify(outcome));
  assert.equal(builds(), 3);
  assert.equal(restarts.length, SANDBOX_RESTARTS);
  assert.deepEqual(restartLines(logged.mock.calls), []);
  assert.equal(existsSync(join(env.home, 'fake-claude.log')), false);
});

test('SF-448: a start that fails naming an entry that still exists, or one the denials did not list, is not started again', async (t) => {
  for (const [name, entry] of [['exists', 'work'], ['unlisted', '.never-listed']] as const) {
    const env = await newEnv(`wrapper-vanished-${name}`);
    await mkdir(join(env.home, 'work'), { recursive: true });
    await script(env, [{}]);
    const { bin, builds, pathDenials } = await vanishingStarts(env, 1);
    const named = join(env.home, entry);
    // Lists ~/.gone 1 (unlisted) or the existing ~/work (exists); bwrap names the latter either way.
    const listing: SessionOptions['pathDenials'] = async (tmp) => {
      const denials = await pathDenials(tmp);
      await writeFile(join(env.home, 'vanished-entry'), named);
      return name === 'exists' ? { ...denials, sandbox: { denyRead: [named], denyWrite: [] } } : denials;
    };
    const logged = t.mock.method(console, 'error', () => undefined);
    const outcome = await oneTurn(env, `${bin}:${process.env.PATH ?? ''}`, [], undefined, listing);
    logged.mock.restore();
    assert.ok(!outcome.ok && outcome.code === 'sandbox_unavailable' && outcome.message.startsWith("bwrap: Can't mkdir ") && outcome.message.endsWith(`/home/${entry}: Read-only file system`), `${name}: ${JSON.stringify(outcome)}`);
    assert.equal(builds(), 1, name);
    assert.deepEqual(restartLines(logged.mock.calls), [], name);
  }
});

test('SF-448: a wrapper that fails with bwrap\'s very line for a listed entry gone, after Claude Code started (its init came), is not started again', async (t) => {
  const env = await newEnv('wrapper-vanished-after-init');
  await mkdir(join(env.home, 'work'), { recursive: true });
  const { builds, pathDenials } = await vanishingStarts(env, 0);
  const bin = join(env.home, 'cut-bin');
  await mkdir(bin);
  // As the test above: Claude Code's output cut after its system/init line, then bwrap's line for the
  // entry the denials listed (gone) and an exit 1.
  await writeFile(join(bin, 'bwrap'), [
    `#!${process.execPath}`,
    "import { spawn } from 'node:child_process';",
    "import { readFileSync } from 'node:fs';",
    "import { createInterface } from 'node:readline';",
    "const argv = process.argv.slice(process.argv.indexOf('--') + 1);",
    "const child = spawn(argv[0], argv.slice(1), { stdio: ['inherit', 'pipe', 'inherit'] });",
    'for await (const line of createInterface({ input: child.stdout })) {',
    "  process.stdout.write(`${line}\\n`);",
    '  if (/"subtype":"init"/.test(line)) {',
    "    child.kill('SIGKILL');",
    `    process.stderr.write(\`bwrap: Can't mkdir \${readFileSync(${JSON.stringify(join(env.home, 'vanished-entry'))}, 'utf8')}: Read-only file system\\n\`, () => process.exit(1));`,
    '    break;',
    '  }',
    '}',
    '',
  ].join('\n'));
  await chmod(join(bin, 'bwrap'), 0o755);
  await script(env, [{}]);
  const seen: string[] = [];
  const logged = t.mock.method(console, 'error', () => undefined);
  const outcome = await oneTurn(env, `${bin}:${process.env.PATH ?? ''}`, seen, undefined, pathDenials);
  logged.mock.restore();
  assert.ok(seen.includes('system/init'), JSON.stringify(seen));
  // bwrap's line as the message (redacted: an environment value of 1 masks the entry's number).
  assert.ok(!outcome.ok && outcome.code === 'sandbox_unavailable' && outcome.message.startsWith("bwrap: Can't mkdir ") && outcome.message.endsWith(': Read-only file system'), JSON.stringify(outcome));
  assert.equal(builds(), 1);
  assert.deepEqual(restartLines(logged.mock.calls), []);
});

test('SF-448: a Claude Code that started (the start line came) and fails with only bwrap\'s very line for a listed entry gone, before any message, is not started again', async (t) => {
  const env = await newEnv('wrapper-vanished-started-silent');
  await mkdir(join(env.home, 'work'), { recursive: true });
  const { builds, pathDenials } = await vanishingStarts(env, 0);
  const bin = join(env.home, 'started-bin');
  await mkdir(bin);
  // A bwrap that runs the wrapper's shell (it writes the start line), which starts, in Claude Code's
  // place, a provider that writes only bwrap's line for the listed entry (gone) and exits 1.
  const provider = join(env.home, 'started-provider');
  await writeFile(provider, ['#!/bin/sh', `printf "bwrap: Can't mkdir %s: Read-only file system\\n" "$(cat '${join(env.home, 'vanished-entry')}')" >&2`, 'exit 1', ''].join('\n'));
  await writeFile(join(bin, 'bwrap'), ['#!/bin/sh', 'while [ "$1" != "--" ]; do shift; done', 'shift', `exec "$1" "$2" "$3" "$4" '${provider}'`, ''].join('\n'));
  await chmod(provider, 0o755);
  await chmod(join(bin, 'bwrap'), 0o755);
  await script(env, [{}]);
  const seen: string[] = [];
  const logged = t.mock.method(console, 'error', () => undefined);
  const outcome = await oneTurn(env, `${bin}:${process.env.PATH ?? ''}`, seen, undefined, pathDenials);
  logged.mock.restore();
  assert.deepEqual(seen, []);
  assert.ok(!outcome.ok && outcome.code === 'sandbox_unavailable' && outcome.message.startsWith("bwrap: Can't mkdir ") && outcome.message.endsWith(': Read-only file system'), JSON.stringify(outcome));
  assert.equal(builds(), 1);
  assert.deepEqual(restartLines(logged.mock.calls), []);
});

// SF-471: how a bwrap of configBindStarts fails: bwrap's line for the wrapper's bind of the config
// (line), for another path (other), the line then more output past what the wrapper keeps (overflow),
// the line with its error output held open by a child left behind (open), or the line written by
// what the start shell runs, after the start line (started).
type BindFailure = 'line' | 'other' | 'overflow' | 'open' | 'started';

// SF-471: a bwrap (bin/bwrap) that logs each launch and fails its first `fails` starts as bwrap
// does when Claude Code rewrote its global config while bwrap set up the sandbox, its line derived
// from the wrapper's own "--bind <path> <path>" of the config (the path ending in /.claude.json), as
// `how` says; then runs as the harness's fake bwrap. The session's path denials, counted, each build
// <n> denying writes to a file of its own (protected <n>, in the worktree, which the wrapper binds
// back read-only), so the wrapper of each launch (launched: its arguments, a line each) shows which
// build it came from. open: the pid of the child left behind is written to bin/held.
async function configBindStarts(env: Awaited<ReturnType<typeof newEnv>>, fails: number, how: BindFailure = 'line'): Promise<{ bin: string; builds: () => number; launches: () => Promise<number>; launched: () => Promise<string[]>; pathDenials: NonNullable<SessionOptions['pathDenials']> }> {
  const bin = join(env.home, 'config-bind-bin');
  await mkdir(bin);
  await mkdir(join(env.home, 'work'), { recursive: true });
  for (const n of [1, 2, 3]) {
    await writeFile(join(env.home, 'work', `protected ${n}`), 'kept\n');
  }
  const [counter, launchLog] = [join(env.home, 'bwrap-fails'), join(env.home, 'bwrap-launches')];
  await writeFile(counter, `${fails}\n`);
  const line = (path: string): string => `printf "bwrap: Can't bind mount /oldroot%s on /newroot%s: Unable to find \\"/newroot%s\\" in mount table${how === 'overflow' ? '' : '\\n'}" "${path}" "${path}" "${path}" >&2`;
  const provider = join(bin, 'provider');
  await writeFile(provider, ['#!/bin/sh', line('$SF_BOUND'), 'exit 1', ''].join('\n'));
  await chmod(provider, 0o755);
  const fail = {
    line: [line('$bound'), 'exit 1'],
    other: [line('$bound.other'), 'exit 1'],
    overflow: [line('$bound'), "head -c 300 /dev/zero | tr '\\0' x >&2", 'exit 1'],
    open: [line('$bound'), `(sleep 5 </dev/null >/dev/null) & echo $! > '${join(bin, 'held')}'`, 'exit 1'],
    started: ['shift', `SF_BOUND=$bound exec "$1" "$2" "$3" "$4" '${provider}'`],
  }[how];
  await writeFile(join(bin, 'bwrap'), [
    '#!/bin/sh',
    // The command's own arguments may hold newlines: one line a launch all the same.
    `{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> '${launchLog}'`,
    `left=$(cat '${counter}')`,
    'if [ "$left" -gt 0 ]; then',
    `  echo $((left - 1)) > '${counter}'`,
    '  bound=',
    '  while [ "$1" != "--" ]; do',
    '    if [ "$1" = --bind ] && [ "$2" = "$3" ]; then case "$2" in */.claude.json) bound=$2 ;; esac; fi',
    '    shift',
    '  done',
    ...fail.map((command) => `  ${command}`),
    'fi',
    `exec '${join(fakeBwrapBin, 'bwrap')}' "$@"`,
    '',
  ].join('\n'));
  await chmod(join(bin, 'bwrap'), 0o755);
  let built = 0;
  const pathDenials = async (): Promise<PathDenials> => {
    built += 1;
    return { tools: [], sandbox: { denyRead: [], denyWrite: [join(env.home, 'work', `protected ${built}`)] }, claudeTmp: { denyRead: [], allowRead: [], allowWrite: [] }, kept: [], hooks: undefined };
  };
  const launched = async (): Promise<string[]> => (await readFile(launchLog, 'utf8').catch(() => '')).split('\n').filter((entry) => entry !== '');
  return { bin, builds: () => built, launches: async () => (await launched()).length, launched, pathDenials };
}

// The lines of console.error a test caught that name a failed config bind.
const bindLines = (calls: ReadonlyArray<{ arguments: unknown[] }>): string[] => calls.map((call) => String(call.arguments[0])).filter((line) => line.includes('mount table'));

// Runs run without CLAUDE_CONFIG_DIR (the test's process may have one): the config is ~/.claude.json.
async function withoutConfigDir<T>(run: () => Promise<T>): Promise<T> {
  const saved = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    return await run();
  } finally {
    if (saved !== undefined) {
      process.env.CLAUDE_CONFIG_DIR = saved;
    }
  }
}

test('SF-471: a wrapper whose first start fails on the config\'s bind, Claude Code having rewritten it, starts again after a short wait with its sandbox built anew; the turn ends as the second start ends; one config restart names the config', async (t) => {
  const env = await newEnv('wrapper-config-once');
  await mkdir(join(env.home, 'work'), { recursive: true });
  await script(env, [{}]);
  const { bin, builds, launched, pathDenials } = await configBindStarts(env, 1);
  const logged = t.mock.method(console, 'error', () => undefined);
  const restarts: SandboxRestart[] = [];
  const outcome = await withoutConfigDir(() => oneTurn(env, `${bin}:${process.env.PATH ?? ''}`, [], undefined, pathDenials, restarts));
  logged.mock.restore();
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  // The second start's sandbox built anew: its denials built again (protected 2), and the second
  // launch's wrapper carries them, not the first build's (protected 1).
  assert.equal(builds(), 2);
  const [first, second, ...more] = await launched();
  assert.deepEqual(more, []);
  const work = await realpath(join(env.home, 'work'));
  const guards = (args: string | undefined, n: number): boolean => args!.includes(`--ro-bind ${join(work, `protected ${n}`)} ${join(work, `protected ${n}`)} `);
  assert.ok(guards(first, 1) && !guards(first, 2), first);
  assert.ok(guards(second, 2) && !guards(second, 1), second);
  assert.equal((await fakeLog(env)).length, 1);
  assert.deepEqual(restarts, [{ what: "The Implementer's sandbox", entry: '~/.claude.json', restart: 1, of: SANDBOX_RESTARTS, reason: 'config_bind' }]);
  assert.deepEqual(bindLines(logged.mock.calls), []);
});

test('SF-471: a start whose config bind line came after the start line (before Claude Code\'s init), one naming another path, one whose error output outgrew what the wrapper keeps, and one whose output had not closed when the wait for it ended, are not started again: sandbox_unavailable', async (t) => {
  for (const how of ['started', 'other', 'overflow', 'open'] as const) {
    const env = await newEnv(`wrapper-config-${how}`);
    await mkdir(join(env.home, 'work'), { recursive: true });
    await script(env, [{}]);
    const { bin, builds, launches, pathDenials } = await configBindStarts(env, 1, how);
    // overflow: a config path long enough that bwrap's line alone fills all the wrapper keeps of its
    // error output (8192 characters, the path three times in it), so what is kept is that line, whole.
    let configDir: string | undefined;
    if (how === 'overflow') {
      const target = (8192 - "bwrap: Can't bind mount /oldroot on /newroot: Unable to find \"/newroot\" in mount table".length) / 3 - '/.claude.json'.length;
      configDir = await realpath(env.home);
      while (configDir.length < target) {
        const room = target - configDir.length - 1;
        configDir = join(configDir, 'c'.repeat(room > 200 ? 150 : room));
      }
    }
    const seen: string[] = [];
    const logged = t.mock.method(console, 'error', () => undefined);
    const restarts: SandboxRestart[] = [];
    const outcome = await withoutConfigDir(() => oneTurn(env, `${bin}:${process.env.PATH ?? ''}`, seen, configDir, pathDenials, restarts));
    logged.mock.restore();
    if (how === 'open') {
      process.kill(Number((await readFile(join(bin, 'held'), 'utf8')).trim()));
    }
    assert.ok(!outcome.ok && outcome.code === 'sandbox_unavailable' && outcome.message.startsWith("bwrap: Can't bind mount "), `${how}: ${JSON.stringify(outcome)}`);
    assert.equal(await launches(), 1, how);
    assert.equal(builds(), 1, how);
    assert.deepEqual(restarts, [], how);
    assert.deepEqual(seen, [], how);
    assert.deepEqual(bindLines(logged.mock.calls), [], how);
    assert.equal(existsSync(join(env.home, 'fake-claude.log')), false, how);
  }
});

test('SF-471: a session closed while a failed config bind waits to start again starts no more once the wait ends: one launch, and the turn ends interrupted', async () => {
  const env = await newEnv('wrapper-config-closed');
  await mkdir(join(env.home, 'work'), { recursive: true });
  await script(env, [{}]);
  const { bin, launches, pathDenials } = await configBindStarts(env, 1);
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  Object.assign(process.env, { HOME: env.home, PATH: `${bin}:${process.env.PATH ?? ''}` });
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    await syncSkills(env.state, process.env, { implement: CHOSEN });
    const finished: FinishedTurn[] = [];
    const restarts: SandboxRestart[] = [];
    const session = new ImplementerSession({ cwd: join(env.home, 'work'), maxTurns: 3, claudePath: FAKE, sandbox: sandboxSettings({}), skills: chosenIn(env.state), pathDenials }, {
      message: async () => undefined, prompt: async () => undefined, idle: async () => undefined,
      turnFinished: async (turn) => {
        finished.push(turn);
        return undefined;
      },
      sandboxRestarted: async (restart) => void restarts.push(restart),
    });
    session.send('go', []);
    while ((await launches()) === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // The start has failed by then and its wait (100 ms at least) runs: close() waits for it to end.
    await new Promise((resolve) => setTimeout(resolve, 40));
    await session.close();
    assert.equal(await launches(), 1);
    assert.deepEqual(finished.map((turn) => turn.end.kind), ['interrupted']);
    assert.deepEqual(restarts, []);
    assert.equal(existsSync(join(env.home, 'fake-claude.log')), false);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});

// Whether the real bwrap starts a wrapper like the Implementer's here (not inside another sandbox).
// The real bwrap, found when this file loads: a test above puts the fake one first on this process's PATH.
const REAL_BWRAP = findBwrap();

function realBwrapStarts(): boolean {
  if (REAL_BWRAP === undefined) {
    return false;
  }
  const probe = spawnSync(REAL_BWRAP, ['--die-with-parent', '--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--', 'true'], { stdio: 'ignore', timeout: 30_000 });
  return probe.status === 0;
}

test('under the real bwrap with the wrapper: a write in the home outside the allowed set, through a link out of the worktree, to ~/.claude/settings.json and to the worktree\'s .git fails; the worktree, the tmp and ~/.claude/projects take one; a file and a Unix socket in the private /tmp are made there and never reach the host\'s /tmp, whose entries are not seen; <config dir>/skills/implement/SKILL.md is the snapshot\'s, read-only, and neither the user\'s skills nor ~/.agents are seen', { skip: process.platform === 'linux' && realBwrapStarts() ? false : 'the real bubblewrap cannot start here' }, async () => {
  const { root, paths, denials, snapshot } = await fixture('wrapper-real');
  await mkdir(join(root, 'home', 'elsewhere'));
  await symlink(join(root, 'home', 'elsewhere'), join(paths.worktree, 'out'));
  // The fixture is under /tmp when the test's temporary folder is (the usual case): then its home is
  // in the private /tmp, where a write lands in the session's tmpfs, never in the host's home, and a
  // host file next to it is not seen.
  const underTmp = within(root, '/tmp');
  const hostOnly = join(root, 'host-only.txt');
  await writeFile(hostOnly, 'host\n');
  const tmpFile = `/tmp/sf-185-${process.pid}.txt`;
  const tmpSocket = `/tmp/sf-185-${process.pid}.sock`;
  const listen = `require('node:net').createServer().listen('${tmpSocket}', () => process.exit(require('node:fs').statSync('${tmpSocket}').isSocket() ? 0 : 1))`;
  const checks: Record<string, string> = {
    home: `echo x > '${join(paths.home, 'outside.txt')}'`,
    link: `echo x > '${join(paths.worktree, 'out', 'escaped.txt')}'`,
    settings: `echo x > '${join(paths.claudeDir, 'settings.json')}'`,
    git: `echo x >> '${join(paths.worktree, '.git')}'`,
    ssh: `cat '${join(paths.home, '.ssh', 'id_ed25519')}'`,
    worktree: `echo x > '${join(paths.worktree, 'ok.txt')}'`,
    tmp: `echo x > '${join(paths.sessionTmp, 'ok.txt')}'`,
    projects: `echo x > '${join(paths.claudeDir, 'projects', 'ok.txt')}'`,
    tmpFile: `echo x > '${tmpFile}' && test -f '${tmpFile}'`,
    tmpSocket: `'${process.execPath}' -e "${listen}"`,
    skillRead: `grep -qx "the factory's implement" '${join(paths.claudeDir, 'skills', 'implement', 'SKILL.md')}'`,
    skillWrite: `echo x > '${join(paths.claudeDir, 'skills', 'implement', 'SKILL.md')}'`,
    userSkill: `cat '${join(paths.claudeDir, 'skills', 'mine', 'SKILL.md')}'`,
    // A skill of the snapshot the Implementer did not choose, and one it would add.
    otherSkill: `cat '${join(paths.claudeDir, 'skills', 'tdd', 'SKILL.md')}'`,
    skillAdd: `mkdir '${join(paths.claudeDir, 'skills', 'added')}'`,
    agents: `ls '${join(paths.home, '.agents', 'skills')}'`,
    ...(underTmp ? { hostTmp: `cat '${hostOnly}'` } : {}),
  };
  const body = Object.entries(checks).map(([name, command]) => `if ${command} 2>/dev/null; then echo ${name}:ok; else echo ${name}:refused; fi`).join('\n');
  const ran = spawnSync(REAL_BWRAP!, [...implementerWrapper(denials, { ...paths, executable: '/bin/sh' }), '--chdir', paths.worktree, '--', '/bin/sh', '-c', body], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(ran.stdout.trim().split('\n'), [
    `home:${underTmp ? 'ok' : 'refused'}`, 'link:refused', 'settings:refused', 'git:refused', 'ssh:refused', 'worktree:ok', 'tmp:ok', 'projects:ok',
    'tmpFile:ok', 'tmpSocket:ok', 'skillRead:ok', 'skillWrite:refused', 'userSkill:refused', 'otherSkill:refused', 'skillAdd:refused', 'agents:refused',
    ...(underTmp ? ['hostTmp:refused'] : []),
  ]);
  assert.equal(await readFile(join(snapshot, 'implement', 'SKILL.md'), 'utf8'), "the factory's implement\n");
  assert.equal(existsSync(join(paths.home, 'outside.txt')), false);
  assert.equal(existsSync(join(root, 'home', 'elsewhere', 'escaped.txt')), false);
  assert.equal(await readFile(join(paths.claudeDir, 'settings.json'), 'utf8'), '{}');
  assert.equal(await readFile(join(paths.worktree, '.git'), 'utf8'), 'gitdir: /nowhere\n');
  assert.equal(await readFile(join(paths.claudeDir, 'projects', 'ok.txt'), 'utf8'), 'x\n');
  // The session's tmp is the host folder, bound on top of the private /tmp.
  assert.equal(await readFile(join(paths.sessionTmp, 'ok.txt'), 'utf8'), 'x\n');
  assert.equal(existsSync(tmpFile), false);
  assert.equal(existsSync(tmpSocket), false);
});
