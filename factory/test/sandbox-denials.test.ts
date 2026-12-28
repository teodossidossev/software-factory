// The path denials of every session the factory starts (SF-100): what is denied for reading and
// writing, what for writing only, what stays (the own worktree and checkout), missing paths left
// out, the sandbox's filesystem lists, the Implementer session building them once, the Task checks'
// parent directory, and no SSH agent in the sessions' and the gate's environment. SF-125: the Codex
// gate's bubblewrap wrapper of the same denyRead list.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sandboxAllowRead, sandboxSettings } from '../src/config.js';
import { FactoryError } from '../src/errors.js';
import { findBwrap, gateEnvironment } from '../src/gate.js';
import { JobStore } from '../src/jobs.js';
import { childEnv, smokePaths } from '../src/live-smoke.js';
import { saveRegistry } from '../src/registry.js';
import { DENIED_TOOLS } from '../src/rules.js';
import {
  absoluteRule, BACKGROUND_REFUSAL, claudeProjectName, claudeUserSettings, cliRuleList, type DenialScope, FACTORY_MCP_SERVER, FILE_GUARD, gateWrapper, gateWrapperFor, HOME_CREDENTIALS, installDir,
  DENIED_FOLDER_MISSING, PATH_DENIAL_UNREPRESENTABLE, type PathDenials, pathDenials, prepareTaskChecksDir, STATE_REFUSAL, taskChecksDir, USER_SETTINGS_WEAKEN_SANDBOX, userSettingsWeakening, withSandboxDenials,
} from '../src/sandbox-denials.js';
import {
  type ConfigBind, configBindFailed, configBindOf, gateSandboxFor, listedEntries, logSandboxRestart, restartOnVanished, SANDBOX_RESTARTS, type SandboxRestart, sandboxRestart, sandboxRestartLine, StartLine, STARTED_PREFIX, startedCommand, vanishedEntry,
} from '../src/sandbox-restart.js';
import { spawnSeccomped } from '../src/seccomp.js';
import { type IdleOutcome, ImplementerSession, sessionEnvironment, withSandboxEnvDenials } from '../src/session.js';
import { implementerWrapper, prepareClaudeState, type WrapperPaths } from '../src/session-wrapper.js';
import { bwrapArgs, hiddenMounts, runTestCommand, type TestsRecord, within } from '../src/test-command.js';
import { failureOf } from '../src/turn-failure.js';
import { mrText } from './support/gate.js';
import { BWRAP_CANNOT_START, bubblewrapStarts, call, type Env, FAKE, fakeLog, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, type Served, stop, temp, useFakeBwrap, waitFor } from './support/harness.js';

// The real bwrap, found when this file loads: layout() puts the fake one first on this process's PATH.
const REAL_BWRAP = findBwrap();


// A factory laid out under root: its config (registry, env file), its state with the worktrees of
// two workspaces, the tunnel client's profile, a home with every credential but ~/.netrc, the
// checkouts of the two workspaces, an installation clone and the Task checks' parent.
interface Layout {
  root: string;
  home: string;
  config: string;
  state: string;
  worktrees: string;
  own: string;
  sibling: string;
  otherWorkspace: string;
  checkout: string;
  otherCheckout: string;
  install: string;
  tmp: string;
  envFile: string;
  tunnel: string;
  env: NodeJS.ProcessEnv;
}

async function layout(name: string): Promise<Layout> {
  // The Implementer sessions of these layouts run with the sandbox on, so inside the (fake) bwrap.
  useFakeBwrap();
  await rm(join(temp, name), { recursive: true, force: true });
  await mkdir(join(temp, name), { recursive: true });
  const root = await realpath(join(temp, name));
  const at = (...parts: string[]): string => join(root, ...parts);
  const l: Layout = {
    root, home: at('home'), config: at('config'), state: at('state'), worktrees: at('state', 'worktrees'),
    own: at('state', 'worktrees', 'app', 'A-1'), sibling: at('state', 'worktrees', 'app', 'A-2'), otherWorkspace: at('state', 'worktrees', 'web'),
    checkout: at('checkouts', 'app'), otherCheckout: at('checkouts', 'web'), install: at('install'), tmp: at('tmp'), envFile: at('secrets', 'factory.env'),
    tunnel: at('tunnel'), env: {},
  };
  for (const dir of [l.own, l.sibling, join(l.otherWorkspace, 'W-1'), join(l.state, 'jobs', 'app', 'A-1'), join(l.state, 'checks'), l.checkout, l.otherCheckout, join(l.install, 'dist', 'src'), l.tmp, l.tunnel, join(l.home, '.claude')]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(l.state, 'dashboard-token'), 'token\n');
  await writeFile(join(l.state, 'queue.json'), '{}\n');
  await mkdir(join(l.root, 'secrets'));
  await writeFile(l.envFile, 'SF_GITHUB_TOKEN=x\n');
  for (const dir of ['.ssh', '.codex', '.aws', '.config/gh', '.config/git']) {
    await mkdir(join(l.home, dir), { recursive: true });
  }
  for (const file of ['.git-credentials', '.config/git/credentials', '.npmrc', '.claude/.credentials.json']) {
    await writeFile(join(l.home, file), 'secret');
  }
  await writeFile(join(l.install, 'package.json'), '{"name":"software-factory"}\n');
  await saveRegistry({ workspaces: { app: { read_checkout: l.checkout }, web: { read_checkout: l.otherCheckout }, gone: { read_checkout: at('checkouts', 'gone') } } }, l.config);
  l.env = { HOME: l.home, SF_CONFIG_DIR: l.config, SF_ENV_FILE: l.envFile, TUNNEL_CLIENT_PROFILE_DIR: l.tunnel };
  return l;
}

const scope = (l: Layout, session: DenialScope['session']): DenialScope => ({
  session, workspace: 'app', checkout: l.checkout, ...(session === 'job' ? { worktree: l.own } : {}), stateDir: l.state, worktreeRoot: l.worktrees,
  env: l.env, moduleDir: join(l.install, 'dist', 'src'), tmp: l.tmp, systemRoot: join(l.root, 'sys'),
});

// The paths of a layout denied for reading and writing in every session; the Task checks' parent
// (every session but a Task check) once it exists. The state directory is one too where it does not
// hold the session's own worktree (a Task check's).
const readWrite = (l: Layout): string[] => [
  l.config, l.envFile, l.tunnel, l.otherCheckout,
  ...HOME_CREDENTIALS.filter((path) => path !== '.netrc').map((path) => join(l.home, path)),
];

const directory = (path: string): Promise<boolean> => stat(path).then((info) => info.isDirectory());

// own: the session's own worktree, which stays (undefined for a Task check).
async function assertDenied(l: Layout, denials: Awaited<ReturnType<typeof pathDenials>>, paths: string[], own: string | undefined): Promise<void> {
  for (const path of paths) {
    const kinds = (await directory(path)) ? ['', '/**'] : [''];
    for (const tool of ['Read', 'Edit', 'Write']) {
      for (const kind of kinds) {
        assert.ok(denials.tools.includes(`${tool}(${absoluteRule(path)}${kind})`), `${tool} ${path}${kind} not denied`);
      }
    }
    assert.ok(denials.sandbox.denyRead.includes(path), `${path} readable by Bash`);
    assert.ok(denials.sandbox.denyWrite.includes(path), `${path} writable by Bash`);
  }
  for (const path of [...denials.sandbox.denyRead, ...denials.sandbox.denyWrite]) {
    assert.ok(path.startsWith('/') && !path.includes('/../'), path);
  }
  // Path rules only, and the factory's own MCP server's tools (SF-099).
  assert.ok(denials.tools.includes(`mcp__${FACTORY_MCP_SERVER}`));
  assert.ok(denials.tools.every((rule) => rule === `mcp__${FACTORY_MCP_SERVER}` || /^(Read|Edit|Write)\(\/\/[^*]+(\/\*\*)?\)$/.test(rule)), denials.tools.join(', '));
  // What stays: the own worktree, the own checkout (its .git too), the home. Inside the state
  // directory, denied whole (SF-336), nothing is listed on its own: not the worktree root (inside
  // it), not the own workspace's folder, not one of its entries.
  for (const path of [...(own !== undefined ? [own] : []), l.checkout, join(l.checkout, '.git'), l.worktrees, join(l.worktrees, 'app'), l.home]) {
    assert.ok(!denials.sandbox.denyRead.includes(path) && !denials.sandbox.denyWrite.includes(path), `${path} is denied`);
    assert.ok(!denials.tools.some((rule) => rule === `Read(${absoluteRule(path)})` || rule === `Read(${absoluteRule(path)}/**)`), `${path} is denied for the tools`);
  }
  for (const path of [join(l.state, 'jobs'), join(l.state, 'dashboard-token'), l.sibling, l.otherWorkspace]) {
    assert.ok(![...denials.sandbox.denyRead, ...denials.sandbox.denyWrite].includes(path) && !denials.tools.some((rule) => rule.includes(absoluteRule(path))), `${path} is listed`);
  }
}

test('an Implementer (and its reviewer) session: every denied path, absolute, for the tools and the sandbox; the own worktree and checkout stay; other jobs, workspaces and the Task checks are denied; missing paths left out', async () => {
  const l = await layout('denials-job');
  await prepareTaskChecksDir(taskChecksDir(l.tmp));
  const denials = await pathDenials(scope(l, 'job'));
  await assertDenied(l, denials, [...readWrite(l), taskChecksDir(l.tmp)], l.own);
  // Missing: ~/.netrc, the literal ~/.config/software-factory, the gone workspace's checkout: nowhere,
  // so the sandbox never leaves a placeholder for them.
  for (const missing of [join(l.home, '.netrc'), join(l.home, '.config', 'software-factory'), join(l.root, 'checkouts', 'gone')]) {
    assert.ok(!denials.sandbox.denyRead.includes(missing) && !denials.sandbox.denyWrite.includes(missing), missing);
    assert.ok(!denials.tools.some((rule) => rule.includes(absoluteRule(missing))), missing);
  }
  // The installation: write-only.
  assert.ok(denials.sandbox.denyWrite.includes(l.install) && !denials.sandbox.denyRead.includes(l.install));
  assert.ok(denials.tools.includes(`Edit(${absoluteRule(l.install)}/**)`) && denials.tools.includes(`Write(${absoluteRule(l.install)}/**)`));
  assert.ok(!denials.tools.some((rule) => rule.startsWith(`Read(${absoluteRule(l.install)}`)));
  // The state directory, which holds the own worktree, whole (SF-336): for reading only, by no tool
  // rule; the own worktree read and written back.
  assert.ok(denials.sandbox.denyRead.includes(l.state) && !denials.sandbox.denyWrite.includes(l.state));
  assert.ok(!denials.tools.some((rule) => rule.endsWith(`(${absoluteRule(l.state)})`) || rule.endsWith(`(${absoluteRule(l.state)}/**)`)), denials.tools.join(', '));
  assert.deepEqual([denials.sandbox.allowRead, denials.sandbox.allowWrite], [[l.own], [l.own]]);
});

test('a Task check session: the same denials, the state directory (every worktree in it) for reading and writing, but not the Task checks\' parent it runs in; nothing read back', async () => {
  const l = await layout('denials-check');
  await prepareTaskChecksDir(taskChecksDir(l.tmp));
  const denials = await pathDenials(scope(l, 'task_check'));
  // No own worktree: the state directory, every ticket's worktree in it, is denied whole (SF-336).
  await assertDenied(l, denials, [...readWrite(l), l.state], undefined);
  assert.ok(!denials.sandbox.denyRead.includes(taskChecksDir(l.tmp)) && !denials.tools.some((rule) => rule.includes('sf-task-checks-')));
  assert.deepEqual([denials.sandbox.allowRead, denials.sandbox.allowWrite], [undefined, undefined]);
});

test('the worktree root outside the state directory (SF-336): both denied whole; only the one that holds the own worktree is denied for reading only, by no tool rule', async () => {
  const l = await layout('denials-root-outside');
  const worktrees = join(l.root, 'worktrees');
  const own = join(worktrees, 'app', 'A-1');
  await mkdir(own, { recursive: true });
  const job = await pathDenials({ ...scope(l, 'job'), worktree: own, worktreeRoot: worktrees });
  await assertDenied(l, job, [...readWrite(l), l.state], own);
  assert.ok(job.sandbox.denyRead.includes(worktrees) && !job.sandbox.denyWrite.includes(worktrees));
  assert.ok(!job.tools.some((rule) => rule.includes(absoluteRule(worktrees))), job.tools.join(', '));
  assert.deepEqual([job.sandbox.allowRead, job.sandbox.allowWrite], [[own], [own]]);
  // A Task check: both for reading and writing.
  const check = await pathDenials({ ...scope(l, 'task_check'), worktreeRoot: worktrees });
  await assertDenied(l, check, [...readWrite(l), l.state, worktrees], undefined);
  // A worktree root reached through a link: denied by both spellings; the own worktree read back by both.
  const link = join(l.root, 'worktrees-link');
  await symlink(worktrees, link);
  const linked = await pathDenials({ ...scope(l, 'job'), worktree: join(link, 'app', 'A-1'), worktreeRoot: link });
  assert.ok(linked.sandbox.denyRead.includes(link) && linked.sandbox.denyRead.includes(worktrees));
  assert.deepEqual([...linked.sandbox.allowRead!].sort(), [join(link, 'app', 'A-1'), own].sort());
});

test('the file-tool guard (SF-336 Fix 1): a kept path that holds the worktree root (a toolchain folder) or the state directory (the checkout) does not open it; only the own worktree is read there', async () => {
  const l = await layout('denials-state-under-kept');
  const ask = (denials: Awaited<ReturnType<typeof pathDenials>>, own: string, path: string): Promise<string | undefined> => guard(denials, own, 'Read', { file_path: path });
  // The worktree root under ~/.npm, a kept toolchain folder.
  const worktrees = join(l.home, '.npm', 'worktrees');
  const own = join(worktrees, 'app', 'A-1');
  const other = join(worktrees, 'app', 'A-2', 'x');
  await mkdir(own, { recursive: true });
  await mkdir(dirname(other), { recursive: true });
  await writeFile(other, 'later\n');
  await writeFile(join(own, 'a.txt'), 'own\n');
  await writeFile(join(l.home, '.npm', 'cache.txt'), 'npm\n');
  const npm = await pathDenials({ ...scope(l, 'job'), worktree: own, worktreeRoot: worktrees });
  assert.equal(await ask(npm, own, other), `${FILE_GUARD} refuses this Read: ${other} is ${STATE_REFUSAL}.`);
  assert.equal(await ask(npm, own, join(own, 'a.txt')), undefined);
  assert.equal(await ask(npm, own, join(l.home, '.npm', 'cache.txt')), undefined);
  assert.ok((await guard(npm, own, 'Grep', { pattern: 'later', path: join(l.home, '.npm') }))?.includes(`holding ${worktrees}`));
  // The state directory, with its worktree root, inside the own checkout, a kept path.
  const state = join(l.checkout, '.sf-state');
  const inside = join(state, 'worktrees', 'app', 'A-1');
  const sibling = join(state, 'worktrees', 'app', 'A-2', 'x');
  await mkdir(inside, { recursive: true });
  await mkdir(dirname(sibling), { recursive: true });
  await writeFile(sibling, 'later\n');
  await writeFile(join(state, 'dashboard-token'), 'token\n');
  await writeFile(join(l.checkout, 'README'), 'checkout\n');
  const checkout = await pathDenials({ ...scope(l, 'job'), worktree: inside, stateDir: state, worktreeRoot: join(state, 'worktrees') });
  for (const path of [join(state, 'dashboard-token'), sibling]) {
    assert.equal(await ask(checkout, inside, path), `${FILE_GUARD} refuses this Read: ${path} is ${STATE_REFUSAL}.`);
  }
  assert.equal(await ask(checkout, inside, join(inside, 'a.txt')), undefined);
  assert.equal(await ask(checkout, inside, join(l.checkout, 'README')), undefined);
});

test('SF-336 Fix 2: a worktree root spelled inside the state directory through a link to a folder elsewhere is denied by its real path, a worktree made later included; a state directory inside the own worktree stays out of the file tools\' reach', async () => {
  const l = await layout('denials-root-link-in-state');
  const read = (denials: Awaited<ReturnType<typeof pathDenials>>, own: string, path: string): Promise<string | undefined> => guard(denials, own, 'Read', { file_path: path });
  // <state>/wt, a link to <root>/ext-worktrees.
  const external = join(l.root, 'ext-worktrees');
  const link = join(l.state, 'wt');
  await mkdir(join(external, 'app', 'A-1'), { recursive: true });
  await symlink(external, link);
  const own = join(link, 'app', 'A-1');
  await writeFile(join(own, 'a.txt'), 'own\n');
  const linked = await pathDenials({ ...scope(l, 'job'), worktree: own, worktreeRoot: link });
  const later = join(external, 'app', 'A-2', 'x');
  await mkdir(dirname(later), { recursive: true });
  await writeFile(later, 'later\n');
  // The Bash sandbox: the external root denied for reading (it holds the own worktree), the own worktree read back by both spellings.
  const filesystem = withSandboxDenials(sandboxSettings({})!, linked.sandbox)!.filesystem!;
  assert.ok(filesystem.denyRead!.includes(external) && filesystem.denyRead!.includes(l.state), filesystem.denyRead!.join(', '));
  assert.ok(!linked.sandbox.denyWrite.includes(external) && !linked.tools.some((rule) => rule.includes(absoluteRule(external))), linked.tools.join(', '));
  assert.deepEqual([...linked.sandbox.allowRead!].sort(), [own, join(external, 'app', 'A-1')].sort());
  // The file tools: the later worktree refused by its real path and through the link; the own worktree read by both.
  for (const path of [later, join(link, 'app', 'A-2', 'x')]) {
    assert.equal(await read(linked, own, path), `${FILE_GUARD} refuses this Read: ${path} is ${STATE_REFUSAL}.`);
  }
  assert.equal(await read(linked, own, join(own, 'a.txt')), undefined);
  assert.equal(await read(linked, own, join(external, 'app', 'A-1', 'a.txt')), undefined);
  // A state directory inside the own worktree, the worktree root elsewhere: its files refused to
  // the read and the write tools, a search of the worktree refused (it holds the state directory);
  // the rest of the worktree read and written.
  const worktrees = join(l.root, 'worktrees-r1');
  const mine = join(worktrees, 'app', 'A-1');
  const state = join(mine, '.sf-state');
  const token = join(state, 'dashboard-token');
  await mkdir(state, { recursive: true });
  await writeFile(token, 'token\n');
  await writeFile(join(mine, 'a.txt'), 'own\n');
  const nested = await pathDenials({ ...scope(l, 'job'), worktree: mine, stateDir: state, worktreeRoot: worktrees });
  assert.ok(nested.sandbox.denyRead.includes(state) && nested.sandbox.denyWrite.includes(state));
  assert.equal(await read(nested, mine, token), `${FILE_GUARD} refuses this Read: ${token} is ${STATE_REFUSAL}.`);
  assert.equal(await guard(nested, mine, 'Write', { file_path: token, content: 'x' }), `${FILE_GUARD} refuses this Write: ${token} is ${STATE_REFUSAL}.`);
  assert.equal(await guard(nested, mine, 'Edit', { file_path: token, old_string: 'token', new_string: 'x' }), `${FILE_GUARD} refuses this Edit: ${token} is ${STATE_REFUSAL}.`);
  assert.ok((await guard(nested, mine, 'Grep', { pattern: 'token', path: mine }))?.includes(`holding ${state}`));
  assert.equal(await read(nested, mine, join(mine, 'a.txt')), undefined);
  assert.equal(await guard(nested, mine, 'Write', { file_path: join(mine, 'b.txt'), content: 'x' }), undefined);
});

test('real paths: a credential reached through a link is denied by both spellings; a dangling link is left out', async () => {
  const l = await layout('denials-links');
  await rm(join(l.home, '.aws'), { recursive: true });
  await mkdir(join(l.root, 'aws-data'));
  await symlink(join(l.root, 'aws-data'), join(l.home, '.aws'));
  await rm(join(l.home, '.npmrc'));
  await symlink(join(l.root, 'nowhere'), join(l.home, '.npmrc'));
  const denials = await pathDenials(scope(l, 'job'));
  for (const path of [join(l.home, '.aws'), join(l.root, 'aws-data')]) {
    assert.ok(denials.sandbox.denyRead.includes(path), path);
    assert.ok(denials.tools.includes(`Read(${absoluteRule(path)}/**)`), path);
  }
  assert.ok(!denials.sandbox.denyRead.includes(join(l.home, '.npmrc')));
});

test('real paths: without SF_ENV_FILE, a secrets.env and a machine.env that are links out of the settings folder are denied by their real paths too', async () => {
  const l = await layout('denials-env-links');
  const { SF_ENV_FILE: _, ...env } = l.env;
  const kept = join(l.root, 'kept');
  await mkdir(kept);
  for (const name of ['secrets.env', 'machine.env']) {
    await writeFile(join(kept, name), 'SF_A=x\n');
    await symlink(join(kept, name), join(l.config, name));
  }
  const denials = await pathDenials({ ...scope(l, 'job'), env });
  for (const path of ['secrets.env', 'machine.env'].flatMap((name) => [join(l.config, name), join(kept, name)])) {
    assert.ok(denials.sandbox.denyRead.includes(path) && denials.sandbox.denyWrite.includes(path), path);
    assert.ok(denials.tools.includes(`Read(${absoluteRule(path)})`), path);
  }
});

test('the factory developing itself: an installation that is, or holds, the own checkout is not denied for writing; other workspaces nested around the own checkout stay', async () => {
  const l = await layout('denials-self');
  const nested = join(l.install, 'repo');
  await mkdir(nested);
  await saveRegistry({ workspaces: { app: { read_checkout: nested }, outer: { read_checkout: l.install } } }, l.config);
  const denials = await pathDenials({ ...scope(l, 'job'), checkout: nested });
  assert.ok(!denials.sandbox.denyWrite.includes(l.install) && !denials.sandbox.denyRead.includes(l.install));
  assert.ok(!denials.tools.some((rule) => rule.includes(absoluteRule(l.install))), denials.tools.join(', '));
});

test('installDir: the Git top-level of the module directory, else the nearest software-factory package', async () => {
  const l = await layout('denials-install');
  assert.equal(await installDir(join(l.install, 'dist', 'src')), l.install);
  const clone = join(l.root, 'clone');
  await mkdir(join(clone, 'factory', 'dist', 'src'), { recursive: true });
  execFileSync('git', ['init', '-q', clone]);
  assert.equal(await installDir(join(clone, 'factory', 'dist', 'src')), clone);
});

test('withSandboxDenials: merged into the sandbox\'s filesystem lists; no sandbox stays none; a path gone since is left out', async () => {
  const l = await layout('denials-merge');
  const denials = { denyRead: [l.sibling, join(l.root, 'gone')], denyWrite: [l.sibling, l.install] };
  const base = sandboxSettings({})!;
  const merged = withSandboxDenials(base, denials)!;
  assert.deepEqual(merged.network, base.network);
  assert.deepEqual(merged.filesystem, { disabled: false, denyRead: [l.sibling], denyWrite: [l.sibling, l.install] });
  assert.equal(withSandboxDenials(undefined, denials), undefined);
  assert.equal(withSandboxDenials(base, undefined), base);
  assert.deepEqual(withSandboxDenials({ ...base, filesystem: { denyRead: ['/x'] } }, denials)!.filesystem!.denyRead, ['/x', l.sibling]);
  await rm(l.sibling, { recursive: true });
  assert.deepEqual(withSandboxDenials(base, denials)!.filesystem, { disabled: false, denyRead: [], denyWrite: [l.install] });
});

test('vanishedEntry (SF-448): both bwrap wordings for a listed entry that is gone, a name with spaces, a colon or a newline included; refused for a path that exists, an unlisted gone path, other bwrap errors and another error on a listed entry', async () => {
  const root = await realpath(await mkdtemp(join(temp, 'vanished-')));
  const kept = join(root, 'kept');
  await writeFile(kept, 'x');
  const goneFile = join(root, 'watch-held.since');
  const goneDir = join(root, '.sf-smoke-nmHs60');
  const odd = join(root, 'a b: c\nd');
  const unlisted = join(root, 'unlisted');
  const listed = [kept, goneFile, goneDir, odd];
  const ro = (wording: string, path: string): string => `bwrap: ${wording} ${path}: Read-only file system\n`;
  assert.equal(vanishedEntry(ro("Can't create file at", goneFile), listed), goneFile);
  assert.equal(vanishedEntry(ro("Can't mkdir", goneDir), listed), goneDir);
  assert.equal(vanishedEntry(ro("Can't mkdir", goneDir).trimEnd(), listed), goneDir);
  assert.equal(vanishedEntry(ro("Can't create file at", odd), listed), odd);
  // bwrap's line must be all the start wrote: output of anything else (a provider that started, a
  // shell, a second line) before or after it makes it another failure.
  assert.equal(vanishedEntry(`warning\n${ro("Can't create file at", odd)}`, listed), undefined);
  assert.equal(vanishedEntry(`${ro("Can't mkdir", goneDir)}Error: the provider failed\n`, listed), undefined);
  assert.equal(vanishedEntry(`${ro("Can't mkdir", goneDir)}\n`, listed), undefined);
  assert.equal(vanishedEntry(` ${ro("Can't mkdir", goneDir)}`, listed), undefined);
  assert.equal(vanishedEntry(ro("Can't create file at", kept), listed), undefined);
  assert.equal(vanishedEntry(ro("Can't mkdir", unlisted), listed), undefined);
  assert.equal(vanishedEntry(`bwrap: Can't mount tmpfs on ${goneDir}: Operation not permitted\n`, listed), undefined);
  assert.equal(vanishedEntry(`bwrap: Can't mkdir ${goneDir}: Permission denied\n`, listed), undefined);
  assert.equal(vanishedEntry(`bwrap: Can't find source path ${goneFile}: No such file or directory\n`, listed), undefined);
  // Only a whole line counts: a listed path that is a prefix of the one bwrap names is not it.
  assert.equal(vanishedEntry(ro("Can't mkdir", `${goneDir}x`), listed), undefined);
  assert.equal(vanishedEntry(ro("Can't mkdir", goneDir), []), undefined);
  assert.equal(vanishedEntry('', listed), undefined);
});

test('listedEntries and gateSandboxFor (SF-448): the denials\' entries as listed and as mounted; the gate\'s listed entries are its denials\', never its temporary folders', async () => {
  const root = await realpath(await mkdtemp(join(temp, 'listed-')));
  await mkdir(join(root, 'real'));
  await symlink(join(root, 'real'), join(root, 'link'));
  assert.deepEqual(listedEntries([join(root, 'a'), join(root, 'link')]), [join(root, 'a'), join(root, 'link'), join(root, 'real')]);
  assert.deepEqual(listedEntries([]), []);
  const l = await layout('sandbox-for');
  const codex = await codexInstall('sandbox-for-codex');
  const options = { worktree: l.own, codexPath: codex.linked, codexHome: join(l.home, '.codex'), iterationDir: join(l.state, 'jobs', 'app', 'A-1'), images: [], tmp: l.tmp };
  const denials = await pathDenials(scope(l, 'job'));
  const sandbox = await gateSandboxFor(scope(l, 'job'), options);
  assert.deepEqual(sandbox, { wrapper: gateWrapper(denials, options), listed: listedEntries(denials.sandbox.denyRead) });
  // The wrapper mounts a tmpfs on /tmp (and on its temporary folder outside /tmp); none is a listed entry.
  const temporary = ['/tmp', resolve(l.tmp)].filter((dir) => sandbox.wrapper.some((arg, index) => arg === '--tmpfs' && sandbox.wrapper[index + 1] === dir));
  assert.ok(temporary.includes('/tmp'), JSON.stringify(sandbox.wrapper));
  assert.deepEqual(temporary.filter((dir) => sandbox.listed.includes(dir)), []);
  assert.ok(sandbox.listed.length > 0);
});

test('sandboxRestart and its line (SF-448): the record names the entry, the home spelled ~; its line is one line', () => {
  assert.deepEqual(sandboxRestart('The gate', '/h/.local/x\ny', 1, '/h'), { what: 'The gate', entry: '~/.local/x\ny', restart: 1, of: SANDBOX_RESTARTS });
  assert.equal(sandboxRestartLine(sandboxRestart('The gate', '/h/.local/x\ny', 1, '/h')), `The gate did not start: "~/.local/x\\ny", a denied entry, vanished before bwrap could hide it; its denials are built again and it starts again (restart 1 of ${SANDBOX_RESTARTS}).`);
  assert.equal(sandboxRestart('The gate', '/other/x', 2, '/h').entry, '/other/x');
  assert.equal(sandboxRestart('The gate', '/hx/y', 2, '/h').entry, '/hx/y');
  assert.equal(sandboxRestart('The gate', '/x', 2, '/').entry, '/x');
  assert.equal(SANDBOX_RESTARTS, 2);
});

test('logSandboxRestart (SF-448): to the log when there is one, awaited, nothing on stderr; to stderr without one; a log that fails leaves the line and why on stderr', async (t) => {
  const restart = sandboxRestart('The x', '/h/gone', 1, '/h');
  const logged = t.mock.method(console, 'error', () => undefined);
  const written: SandboxRestart[] = [];
  await logSandboxRestart(restart, async (entry) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    written.push(entry);
  });
  assert.deepEqual([written, logged.mock.callCount()], [[restart], 0]);
  await logSandboxRestart(restart, undefined);
  await logSandboxRestart(restart, async () => Promise.reject(new Error('disk full')));
  logged.mock.restore();
  assert.deepEqual(logged.mock.calls.map((call) => call.arguments[0]), [sandboxRestartLine(restart), `${sandboxRestartLine(restart)} Not written to the job's log: disk full`]);
});

test('startedCommand and StartLine (SF-448): the shell writes the start line before it runs the command; the line is told and cut out whole or in pieces, and anything else, a wrong nonce or a line cut short, is no start line and is handed on as it came', () => {
  const line = new StartLine();
  const command = startedCommand(line.nonce, ['/bin/sh', '-c', 'echo ran; echo "$0 its arg" >&2', 'with space']);
  const ran = spawnSync(command[0]!, command.slice(1), { encoding: 'utf8' });
  assert.equal(ran.stdout, 'ran\n');
  assert.equal(ran.stderr, `${STARTED_PREFIX} ${line.nonce}\nwith space its arg\n`);
  assert.equal(line.chunk(ran.stderr), 'with space its arg\n');
  assert.equal(line.started, true);
  assert.equal(line.chunk('later\n'), 'later\n');
  assert.equal(line.end(), '');
  // In pieces, and alone (nothing after it).
  const pieces = new StartLine();
  assert.equal(pieces.chunk(STARTED_PREFIX), '');
  assert.equal(pieces.chunk(` ${pieces.nonce}`), '');
  assert.equal(pieces.started, false);
  assert.equal(pieces.chunk('\n'), '');
  assert.equal(pieces.started, true);
  assert.equal(pieces.end(), '');
  // bwrap's line, at once: no start line, handed on at once.
  const bwrap = new StartLine();
  assert.equal(bwrap.chunk("bwrap: Can't mkdir /h/x: Read-only file system\n"), "bwrap: Can't mkdir /h/x: Read-only file system\n");
  assert.equal(bwrap.started, false);
  // Another nonce, or the line cut short at the end.
  const other = new StartLine();
  const forged = `${STARTED_PREFIX} ${new StartLine().nonce}\nbwrap: x\n`;
  assert.equal(`${other.chunk(forged)}${other.end()}`, forged);
  assert.equal(other.started, false);
  const short = new StartLine();
  assert.equal(short.chunk(`${STARTED_PREFIX} ${short.nonce.slice(0, 4)}`), '');
  assert.equal(short.end(), `${STARTED_PREFIX} ${short.nonce.slice(0, 4)}`);
  assert.equal(short.started, false);
});

test('restartOnVanished (SF-448): a failure naming a vanished entry starts again after again(), at most twice, each restart written to the log before the next start; any other failure, a refused restart or the third failure is thrown as it is', async (t) => {
  const vanishing = (n: number): Error & { vanished: string } => Object.assign(new Error(`failed ${n}`), { vanished: `/h/gone ${n}` });
  const logged = t.mock.method(console, 'error', () => undefined);
  // The log, and what each start saw written before it began.
  const written: SandboxRestart[] = [];
  const log = async (restart: SandboxRestart): Promise<void> => void written.push(restart);
  const seen: number[] = [];
  let starts = 0;
  let agains = 0;
  assert.equal(await restartOnVanished('The x', async () => (seen.push(written.length), (starts += 1) === 1 ? Promise.reject(vanishing(starts)) : 'ran'), () => ((agains += 1), true), log, '/h'), 'ran');
  assert.deepEqual([starts, agains, seen], [2, 1, [0, 1]]);
  starts = 0;
  agains = 0;
  await assert.rejects(restartOnVanished('The x', async () => Promise.reject(vanishing((starts += 1))), () => ((agains += 1), true), log, '/h'), { message: 'failed 3' });
  assert.deepEqual([starts, agains], [1 + SANDBOX_RESTARTS, SANDBOX_RESTARTS]);
  starts = 0;
  await assert.rejects(restartOnVanished('The x', async () => Promise.reject(vanishing((starts += 1))), () => false, log, '/h'), { message: 'failed 1' });
  assert.equal(starts, 1);
  starts = 0;
  await assert.rejects(restartOnVanished('The x', async () => Promise.reject(Object.assign(new Error('other'), { vanished: 7 }, { n: (starts += 1) })), () => true, log, '/h'), { message: 'other' });
  await assert.rejects(restartOnVanished('The x', async () => Promise.reject(new Error('plain')), () => true, log, '/h'), { message: 'plain' });
  assert.equal(starts, 1);
  assert.deepEqual(written, [sandboxRestart('The x', '/h/gone 1', 1, '/h'), sandboxRestart('The x', '/h/gone 1', 1, '/h'), sandboxRestart('The x', '/h/gone 2', 2, '/h')]);
  assert.equal(logged.mock.callCount(), 0);
  // Without a log, the line goes to stderr.
  starts = 0;
  assert.equal(await restartOnVanished('The x', async () => ((starts += 1) === 1 ? Promise.reject(vanishing(starts)) : 'ran'), () => true, undefined, '/h'), 'ran');
  logged.mock.restore();
  assert.deepEqual(logged.mock.calls.map((call) => call.arguments[0]), [sandboxRestartLine(sandboxRestart('The x', '/h/gone 1', 1, '/h'))]);
});

// bwrap's line when the config's bind fails (SF-471), as it writes it: the source under /oldroot, the destination under /newroot twice.
const bindLine = (bind: Pick<ConfigBind, 'source' | 'destination'>): string => `bwrap: Can't bind mount /oldroot${bind.source} on /newroot${bind.destination}: Unable to find "/newroot${bind.destination}" in mount table\n`;

test('configBindOf and configBindFailed (SF-471): the Implementer\'s own --bind of the config and the gate\'s hide of it, at its mount point; bwrap\'s whole line for that bind matches, default and custom config paths, a spaced one included; another path or source, extra stderr or another bind does not', async () => {
  const root = await realpath(await mkdtemp(join(temp, 'config-bind-')));
  const home = join(root, 'home');
  const custom = join(root, 'claude config');
  await mkdir(home);
  await mkdir(custom);
  await writeFile(join(home, '.claude.json'), '{}');
  await writeFile(join(custom, '.claude.json'), '{}');
  for (const entry of [join(home, '.claude.json'), join(custom, '.claude.json')]) {
    const self = configBindOf(['--ro-bind', '/', '/', '--ro-bind', '/dev/null', join(home, 'x'), '--bind', entry, entry], 'self', entry, home);
    assert.deepEqual(self, { source: entry, destination: entry, entry, home });
    const hide = configBindOf(['--tmpfs', '/tmp', '--ro-bind', '/dev/null', entry, '--ro-bind', entry, entry], 'hide', entry, home);
    assert.deepEqual(hide, { source: '/dev/null', destination: entry, entry, home });
    for (const bind of [self!, hide!]) {
      assert.equal(configBindFailed(bindLine(bind), bind), true, entry);
      assert.equal(configBindFailed(bindLine(bind).trimEnd(), bind), true, entry);
      // bwrap's line must be all the start wrote.
      for (const stderr of [`${bindLine(bind)}\n`, `warning\n${bindLine(bind)}`, `${bindLine(bind)}Error: the provider failed\n`, ` ${bindLine(bind)}`, '']) {
        assert.equal(configBindFailed(stderr, bind), false, JSON.stringify(stderr));
      }
      // Another path or source, and the operands without bwrap's roots.
      assert.equal(configBindFailed(bindLine({ ...bind, destination: `${bind.destination}x` }), bind), false);
      assert.equal(configBindFailed(bindLine({ ...bind, source: '/dev/zero' }), bind), false);
      assert.equal(configBindFailed(`bwrap: Can't bind mount ${bind.source} on ${bind.destination}: Unable to find "${bind.destination}" in mount table\n`, bind), false);
      assert.equal(configBindFailed(`bwrap: Can't mkdir ${bind.destination}: Read-only file system\n`, bind), false);
    }
  }
  // A config reached through a link: bound at its real path, named as selected.
  const linked = join(root, 'linked.json');
  const real = join(custom, '.claude.json');
  await symlink(real, linked);
  assert.deepEqual(configBindOf(['--bind', real, real], 'self', linked, home), { source: real, destination: real, entry: linked, home });
  assert.equal(configBindOf(['--bind', linked, linked], 'self', linked, home), undefined);
  // A relative config (a relative CLAUDE_CONFIG_DIR): named absolute, the link it may hold kept as spelled.
  const relativeLinked = relative(process.cwd(), linked);
  assert.deepEqual(configBindOf(['--bind', real, real], 'self', relativeLinked, home), { source: real, destination: real, entry: linked, home });
  // Not the exact bind: none.
  const entry = join(home, '.claude.json');
  for (const wrapper of [[], ['--bind', entry, join(root, 'elsewhere')], ['--ro-bind', entry, entry], ['--tmpfs', entry], ['--ro-bind', '/dev/zero', entry], ['--bind', '/dev/null', entry]]) {
    assert.equal(configBindOf(wrapper, 'self', entry, home), undefined, wrapper.join(' '));
    assert.equal(configBindOf(wrapper, 'hide', entry, home), undefined, wrapper.join(' '));
  }
});

test('gateSandboxFor (SF-471): configBind only when the wrapper hides the config with --ro-bind /dev/null, the config of the scope\'s environment (CLAUDE_CONFIG_DIR, a spaced one or a relative one, included) under its HOME', async () => {
  const root = await realpath(await mkdtemp(join(temp, 'sandbox-for-config-')));
  try {
    const at = (...parts: string[]): string => join(root, ...parts);
    const own = at('state', 'worktrees', 'app', 'A-1');
    for (const dir of [own, at('checkout'), at('config'), at('home', '.claude'), at('iteration'), at('custom')]) {
      await mkdir(dir, { recursive: true });
    }
    await saveRegistry({ workspaces: { app: { read_checkout: at('checkout') } } }, at('config'));
    const codex = await codexInstall('sandbox-for-config-codex');
    // The home and the custom configs' folder bound back read-only (as images): the config inside is
    // hidden again after them, so the hide bind is there wherever the fixture lies (under /tmp, whose
    // empty tmpfs would otherwise hide it whole, or not).
    const options = { worktree: own, codexPath: codex.linked, codexHome: at('codex-home'), iterationDir: at('iteration'), images: [at('home'), at('custom')], tmp: '/tmp' };
    const scopeOf = (env: NodeJS.ProcessEnv): DenialScope => ({
      session: 'job', workspace: 'app', checkout: at('checkout'), worktree: own, stateDir: at('state'), worktreeRoot: at('state', 'worktrees'), configDir: at('config'),
      env: { HOME: at('home'), SF_CONFIG_DIR: at('config'), SF_ENV_FILE: at('none.env'), ...env }, systemRoot: at('sys'),
    });
    // No ~/.claude.json: nothing hides it.
    const without = await gateSandboxFor(scopeOf({}), options);
    assert.equal('configBind' in without, false);
    const config = at('home', '.claude.json');
    await writeFile(config, '{}');
    const hidden = await gateSandboxFor(scopeOf({}), options);
    assert.deepEqual(hidden.configBind, { source: '/dev/null', destination: config, entry: config, home: at('home') });
    assert.ok(hidden.wrapper.some((arg, index) => arg === '--ro-bind' && hidden.wrapper[index + 1] === '/dev/null' && hidden.wrapper[index + 2] === config), JSON.stringify(hidden.wrapper));
    // CLAUDE_CONFIG_DIR, outside the home and spaced: its .claude.json, the home still the scope's.
    const custom = at('custom', 'claude config');
    await mkdir(custom);
    await writeFile(join(custom, '.claude.json'), '{}');
    const customized = await gateSandboxFor(scopeOf({ CLAUDE_CONFIG_DIR: custom }), options);
    assert.deepEqual(customized.configBind, { source: '/dev/null', destination: join(custom, '.claude.json'), entry: join(custom, '.claude.json'), home: at('home') });
    // A relative CLAUDE_CONFIG_DIR (from the working folder), outside the home: its entry absolute, so
    // its restart record names it absolute.
    const relativeDir = relative(process.cwd(), custom);
    assert.ok(!isAbsolute(relativeDir), relativeDir);
    const relativeBind = (await gateSandboxFor(scopeOf({ CLAUDE_CONFIG_DIR: relativeDir }), options)).configBind;
    assert.deepEqual(relativeBind, { source: '/dev/null', destination: join(custom, '.claude.json'), entry: join(custom, '.claude.json'), home: at('home') });
    assert.equal(sandboxRestart('The x', relativeBind!.entry, 1, relativeBind!.home, 'config_bind').entry, join(custom, '.claude.json'));
    // The same config bound otherwise (not the hide): none.
    assert.equal(configBindOf(customized.wrapper.map((arg) => (arg === '/dev/null' ? '/dev/zero' : arg)), 'hide', join(custom, '.claude.json'), at('home')), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('restartOnVanished (SF-471): a vanished entry, then a failed config bind (after its wait), then a third failure: two restarts in all, the third failure ends the start; a session closed during the wait starts no more', async (t) => {
  const logged = t.mock.method(console, 'error', () => undefined);
  const written: SandboxRestart[] = [];
  const log = async (restart: SandboxRestart): Promise<void> => void written.push(restart);
  const failures = [
    Object.assign(new Error('failed 1'), { vanished: '/h/gone 1' }),
    Object.assign(new Error('failed 2'), { configBind: '/h/.claude.json' }),
    Object.assign(new Error('failed 3'), { configBind: '/h/.claude.json' }),
  ];
  let starts = 0;
  const prepared: number[] = [];
  const startedAt: number[] = [];
  await assert.rejects(restartOnVanished('The x', async () => (startedAt.push(Date.now()), Promise.reject(failures[(starts += 1) - 1])), () => (prepared.push(Date.now()), true), log, '/h'), { message: 'failed 3' });
  assert.equal(starts, 3);
  assert.equal(prepared.length, SANDBOX_RESTARTS);
  assert.deepEqual(written, [sandboxRestart('The x', '/h/gone 1', 1, '/h'), sandboxRestart('The x', '/h/.claude.json', 2, '/h', 'config_bind')]);
  assert.deepEqual(written[1], { what: 'The x', entry: '~/.claude.json', restart: 2, of: SANDBOX_RESTARTS, reason: 'config_bind' });
  // The config bind's restart came after its wait (at least 100 ms); the vanished entry's at once.
  assert.ok(prepared[1]! - startedAt[1]! >= 95, JSON.stringify([startedAt, prepared]));
  // Closed during the wait: prepareRestart, asked after it, refuses; the failure stands and nothing is written.
  let closed = false;
  starts = 0;
  const closing = restartOnVanished('The x', async () => {
    starts += 1;
    throw failures[1];
  }, () => !closed, log, '/h');
  await new Promise((resolve) => setTimeout(resolve, 20));
  closed = true;
  await assert.rejects(closing, { message: 'failed 2' });
  assert.equal(starts, 1);
  assert.equal(written.length, 2);
  logged.mock.restore();
  assert.equal(logged.mock.callCount(), 0);
});

test('sandboxRestartLine (SF-471): config_bind names the config in bwrap\'s words, ~ under the home and absolute elsewhere; no reason or an unknown one reads as a vanished entry', () => {
  assert.equal(sandboxRestartLine(sandboxRestart("The gate's sandbox", '/h/.claude.json', 1, '/h', 'config_bind')), `The gate's sandbox did not start: bwrap could not find the bind mount for "~/.claude.json" in its mount table. Starting again (restart 1 of ${SANDBOX_RESTARTS}).`);
  assert.equal(sandboxRestartLine(sandboxRestart('The x', '/c d/.claude.json', 2, '/h', 'config_bind')), `The x did not start: bwrap could not find the bind mount for "/c d/.claude.json" in its mount table. Starting again (restart 2 of ${SANDBOX_RESTARTS}).`);
  assert.equal('reason' in sandboxRestart('The x', '/h/gone', 1, '/h'), false);
  const unknown = { ...sandboxRestart('The x', '/h/gone', 1, '/h'), reason: 'other' } as unknown as SandboxRestart;
  assert.equal(sandboxRestartLine(unknown), sandboxRestartLine(sandboxRestart('The x', '/h/gone', 1, '/h')));
});

test('the Task checks\' parent: made 0700, a wider mode narrowed, a link or a file refused with task_check_dir_unsafe', async () => {
  const l = await layout('denials-checks-dir');
  const dir = taskChecksDir(l.tmp);
  assert.equal(dir, join(l.tmp, `sf-task-checks-${process.getuid!()}`));
  assert.equal(await prepareTaskChecksDir(dir), dir);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  await chmod(dir, 0o755);
  await prepareTaskChecksDir(dir);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  await rm(dir, { recursive: true });
  await mkdir(join(l.root, 'elsewhere'));
  await symlink(join(l.root, 'elsewhere'), dir);
  await assert.rejects(prepareTaskChecksDir(dir), (error: { code?: string }) => error.code === 'task_check_dir_unsafe');
  await rm(dir);
  await writeFile(dir, '');
  await assert.rejects(prepareTaskChecksDir(dir), (error: { code?: string }) => error.code === 'task_check_dir_unsafe');
});

test('no SSH agent: SSH_AUTH_SOCK reaches neither a Claude session nor the Codex gate', () => {
  const env = { PATH: '/bin', HOME: '/h', SSH_AUTH_SOCK: '/run/agent.sock', ANTHROPIC_API_KEY: 'k', SF_STATE_DIR: '/s' };
  assert.deepEqual(sessionEnvironment(env), { PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'k', SHLVL: '1' });
  // SF-125: the gate gets no other tool's key either.
  assert.deepEqual(gateEnvironment(env), { PATH: '/bin', HOME: '/h' });
});

test('SF-626: SHLVL is 1 in a session\'s environment, whatever the given environment has', () => {
  for (const given of [{}, { SHLVL: '0' }, { SHLVL: '5' }]) {
    assert.equal(sessionEnvironment({ PATH: '/bin', HOME: '/h', ...given }).SHLVL, '1', JSON.stringify(given));
  }
});

test('SF-626: a bash that a session starts with a socket as its input does not read ~/.bashrc; without SHLVL it does', async (t) => {
  const home = await mkdtemp(join(temp, 'bashrc-home-'));
  await writeFile(join(home, '.bashrc'), 'echo from-bashrc\n');
  // Node gives a child a socket for a piped input; the command says so itself.
  const output = (env: Record<string, string>): string => {
    const ran = spawnSync('bash', ['-c', '[ -S /dev/stdin ] && echo from-command'], { env, encoding: 'utf8', stdio: 'pipe' });
    assert.deepEqual([ran.error, ran.status], [undefined, 0], ran.stderr);
    return ran.stdout;
  };
  const environment = sessionEnvironment({ PATH: process.env.PATH, HOME: home });
  assert.equal(output(environment), 'from-command\n');
  const { SHLVL: _level, ...without } = environment;
  const read = output(without);
  if (read === 'from-command\n') {
    t.skip('this bash was built without the habit of reading ~/.bashrc when its input is a socket');
    return;
  }
  assert.equal(read, 'from-bashrc\nfrom-command\n');
});

test('the Implementer session: every query gets the prompt\'s deny list plus the path denials and the sandbox with their filesystem lists, built once per session object; a failing build fails the turn', async () => {
  const l = await layout('denials-session');
  const env = { home: l.home, state: l.state, config: l.config };
  await script(env, [{}, {}]);
  let built = 0;
  const denials = await pathDenials(scope(l, 'job'));
  const sandbox = sandboxSettings({})!;
  const home = process.env.HOME;
  process.env.HOME = l.home;
  try {
    const outcomes: IdleOutcome[] = [];
    let idle: () => void = () => undefined;
    const session = new ImplementerSession({
      cwd: l.own, maxTurns: 3, claudePath: FAKE, sandbox, pathDenials: async () => {
        built += 1;
        return denials;
      },
    }, { message: async () => undefined, prompt: async () => undefined, idle: async (outcome) => {
      outcomes.push(outcome);
      idle();
    } });
    for (const prompt of ['first', 'second']) {
      const done = new Promise<void>((resolve) => (idle = resolve));
      session.send(prompt, DENIED_TOOLS);
      await done;
    }
    assert.deepEqual(outcomes.map((outcome) => outcome.ok), [true, true]);
    assert.equal(built, 1);
    const log = await fakeLog(env);
    assert.equal(log.length, 2);
    for (const entry of log) {
      const deny = entry.argv.find((arg) => arg.startsWith('--disallowedTools='))!.slice('--disallowedTools='.length).split(',');
      assert.deepEqual(deny, [...DENIED_TOOLS, ...denials.tools]);
      const settings = JSON.parse(entry.argv[entry.argv.indexOf('--settings') + 1]!) as { sandbox: typeof sandbox };
      // SF-123: with the session environment's credentials, if any, hidden from sandboxed commands.
      // The host's temporary roots denied (here only the layout's tmp, which holds no kept path); the
      // own worktree read and written back from the state directory, denied whole (SF-336).
      assert.deepEqual(denials.claudeTmp, { denyRead: [l.tmp], allowRead: [], allowWrite: [] });
      const filesystem = { disabled: false, denyRead: [...denials.sandbox.denyRead, l.tmp], denyWrite: denials.sandbox.denyWrite, allowRead: [l.own], allowWrite: [l.own] };
      assert.deepEqual(settings.sandbox, withSandboxEnvDenials({ ...sandbox, filesystem }, sessionEnvironment()));
    }

    // A session whose denials cannot be built runs no turn.
    const failed = new Promise<IdleOutcome>((resolve) => {
      const broken = new ImplementerSession({ cwd: l.own, maxTurns: 3, claudePath: FAKE, sandbox, pathDenials: () => Promise.reject(new Error('registry unreadable')) }, {
        message: async () => undefined, prompt: async () => undefined, idle: async (outcome) => resolve(outcome),
      });
      broken.send('third', DENIED_TOOLS);
    });
    const outcome = await failed;
    assert.deepEqual(outcome.ok ? undefined : [outcome.code, outcome.message], ['session_failed', 'registry unreadable']);
    assert.equal((await fakeLog(env)).length, 2);
  } finally {
    process.env.HOME = home;
  }
  // Unused directories stay as they were.
  assert.deepEqual(await readdir(l.tmp), []);
});

test('cliRuleList reads --disallowedTools as the installed CLI does: commas and spaces split only outside parentheses, up to the next ")"', () => {
  assert.deepEqual(cliRuleList(['Bash(git commit:*),Read(**/.env) Edit']), ['Bash(git commit:*)', 'Read(**/.env)', 'Edit']);
  assert.deepEqual(cliRuleList(['Read(//a,b c/**),Write(//x)']), ['Read(//a,b c/**)', 'Write(//x)']);
  // An escaped ")" closes the parentheses all the same: what follows splits.
  assert.deepEqual(cliRuleList(['Read(//a \\(b\\) c)']), ['Read(//a \\(b\\)', 'c)']);
  assert.deepEqual(cliRuleList(['', ' , ']), []);
});

test('a comma in a denied path (the config directory, the env file): the complete rules reach the CLI through the Implementer\'s --disallowedTools; a path the CLI would cut refuses the session', async () => {
  const l = await layout('denials-comma');
  const config = join(l.root, 'sf,config');
  const envFile = join(l.root, 'env,dir', 'factory.env');
  await mkdir(join(l.root, 'env,dir'));
  await writeFile(envFile, 'SF_GITHUB_TOKEN=x\n');
  await saveRegistry({ workspaces: { app: { read_checkout: l.checkout } } }, config);
  const commaScope = { ...scope(l, 'job'), env: { ...l.env, SF_CONFIG_DIR: config, SF_ENV_FILE: envFile } };
  const denials = await pathDenials(commaScope);
  for (const rule of [`Read(/${config})`, `Read(/${config}/**)`, `Edit(/${config}/**)`, `Write(/${config}/**)`, `Read(/${envFile})`, `Edit(/${envFile})`, `Write(/${envFile})`]) {
    assert.ok(denials.tools.includes(rule), rule);
  }
  assert.deepEqual(cliRuleList([denials.tools.join(',')]), denials.tools);

  // Through the session to the (fake) CLI: the logged argument, read as the CLI reads it.
  const env = { home: l.home, state: l.state, config };
  await script(env, [{}]);
  const home = process.env.HOME;
  process.env.HOME = l.home;
  try {
    const outcome = await new Promise<IdleOutcome>((resolve) => {
      const session = new ImplementerSession({ cwd: l.own, maxTurns: 3, claudePath: FAKE, sandbox: sandboxSettings({}), pathDenials: () => pathDenials(commaScope) }, {
        message: async () => undefined, prompt: async () => undefined, idle: async (ended) => resolve(ended),
      });
      session.send('go', DENIED_TOOLS);
    });
    assert.equal(outcome.ok, true);
  } finally {
    process.env.HOME = home;
  }
  const [entry] = await fakeLog(env);
  const sent = cliRuleList([entry!.argv.find((arg) => arg.startsWith('--disallowedTools='))!.slice('--disallowedTools='.length)]);
  assert.deepEqual(sent, [...DENIED_TOOLS, ...denials.tools]);

  // A path with a space after a ")" cannot be one rule for the CLI: no session starts without its denial.
  const cut = join(l.root, 'a (b) c');
  await mkdir(cut);
  await writeFile(join(cut, 'factory.env'), 'SF_GITHUB_TOKEN=x\n');
  await assert.rejects(pathDenials({ ...commaScope, env: { ...commaScope.env, SF_ENV_FILE: join(cut, 'factory.env') } }), (error: { code?: string }) => error.code === PATH_DENIAL_UNREPRESENTABLE);
  // Spaces and parentheses without that are fine.
  const fine = join(l.root, 'my dir (2)');
  await mkdir(fine);
  await writeFile(join(fine, 'factory.env'), 'x\n');
  const spaced = await pathDenials({ ...commaScope, env: { ...commaScope.env, SF_ENV_FILE: join(fine, 'factory.env') } });
  assert.ok(spaced.tools.includes(`Read(/${join(l.root, 'my dir \\(2\\)', 'factory.env')})`), spaced.tools.join(', '));
  assert.deepEqual(cliRuleList([spaced.tools.join(',')]), spaced.tools);
});

test('clean user settings: the factory\'s --settings pins filesystem isolation on with the denials, and the session may not write the user settings nor the global config (missing too)', async () => {
  const l = await layout('denials-user-settings');
  const userSettings = join(l.home, '.claude', 'settings.json');
  await writeFile(userSettings, `${JSON.stringify({ model: 'x', sandbox: { enabled: true, filesystem: { allowRead: [join(l.root, 'elsewhere')] } } })}\n`);
  const global = join(l.home, '.claude.json');
  const denials = await pathDenials(scope(l, 'job'));
  for (const rule of [`Edit(/${userSettings})`, `Write(/${userSettings})`, `Edit(/${global})`, `Write(/${global})`]) {
    assert.ok(denials.tools.includes(rule), rule);
  }
  // Readable as before; the existing file denied for Bash's writes, the missing one left out of the
  // sandbox (no placeholder).
  assert.ok(!denials.tools.includes(`Read(/${userSettings})`));
  assert.ok(denials.sandbox.denyWrite.includes(userSettings) && !denials.sandbox.denyRead.includes(userSettings));
  assert.ok(!denials.sandbox.denyWrite.includes(global));

  // What reaches the (fake) CLI: the flag settings, which outrank the user's, keep filesystem
  // isolation on and carry the read denials.
  const env = { home: l.home, state: l.state, config: l.config };
  await script(env, [{}]);
  const home = process.env.HOME;
  process.env.HOME = l.home;
  try {
    const outcome = await new Promise<IdleOutcome>((resolve) => {
      const session = new ImplementerSession({ cwd: l.own, maxTurns: 3, claudePath: FAKE, sandbox: sandboxSettings({}), pathDenials: () => pathDenials(scope(l, 'job')) }, {
        message: async () => undefined, prompt: async () => undefined, idle: async (ended) => resolve(ended),
      });
      session.send('go', DENIED_TOOLS);
    });
    assert.equal(outcome.ok, true);
  } finally {
    process.env.HOME = home;
  }
  const [entry] = await fakeLog(env);
  assert.ok(entry!.argv.includes('--setting-sources=user,project') || entry!.argv.join(' ').includes('user,project'), entry!.argv.join(' '));
  const settings = JSON.parse(entry!.argv[entry!.argv.indexOf('--settings') + 1]!) as { sandbox: { allowUnsandboxedCommands: boolean; filesystem: { disabled: boolean; denyRead: string[]; denyWrite: string[] } } };
  assert.equal(settings.sandbox.filesystem.disabled, false);
  assert.equal(settings.sandbox.allowUnsandboxedCommands, false);
  assert.ok(settings.sandbox.filesystem.denyRead.includes(join(l.home, '.ssh')) && settings.sandbox.filesystem.denyWrite.includes(userSettings));
  const sent = cliRuleList([entry!.argv.find((arg) => arg.startsWith('--disallowedTools='))!.slice('--disallowedTools='.length)]);
  assert.ok(sent.includes(`Write(/${userSettings})`) && sent.includes(`Edit(/${global})`), sent.join(', '));

  // CLAUDE_CONFIG_DIR moves both.
  assert.deepEqual(claudeUserSettings({ CLAUDE_CONFIG_DIR: '/c' }, '/h'), ['/c/settings.json', '/c/.claude.json']);
  assert.deepEqual(claudeUserSettings({}, '/h'), ['/h/.claude/settings.json', '/h/.claude.json']);
});

test('the global config (SF-099: it holds the MCP URL with its token after claude mcp add) is denied for reading too, by the tools and Bash, under CLAUDE_CONFIG_DIR as well', async () => {
  const l = await layout('denials-global-config');
  const global = join(l.home, '.claude.json');
  await writeFile(global, `${JSON.stringify({ mcpServers: { 'software-factory': { type: 'http', url: 'http://127.0.0.1:8787/mcp/x' } } })}\n`);
  const userSettings = join(l.home, '.claude', 'settings.json');
  await writeFile(userSettings, '{}\n');
  const denials = await pathDenials(scope(l, 'job'));
  for (const tool of ['Read', 'Edit', 'Write']) {
    assert.ok(denials.tools.includes(`${tool}(/${global})`), `${tool} ${global}`);
  }
  assert.ok(denials.sandbox.denyRead.includes(global) && denials.sandbox.denyWrite.includes(global));
  // The user settings stay readable (no secret there), denied for writing only.
  assert.ok(!denials.tools.includes(`Read(/${userSettings})`) && !denials.sandbox.denyRead.includes(userSettings));
  // A Task check too.
  const check = await pathDenials(scope(l, 'task_check'));
  assert.ok(check.tools.includes(`Read(/${global})`) && check.sandbox.denyRead.includes(global));
  // The factory's own MCP server, as the docs name it: no session may use its tools, whatever the
  // scope Claude Code loaded it from.
  for (const denials of [await pathDenials(scope(l, 'job')), check]) {
    assert.ok(denials.tools.includes(`mcp__${FACTORY_MCP_SERVER}`), denials.tools.join(', '));
  }
  assert.equal(FACTORY_MCP_SERVER, 'software-factory');
  // Claude Code's backups of the global config hold the same token once it exists.
  const backups = join(l.home, '.claude', 'backups');
  await mkdir(backups);
  await writeFile(join(backups, '.claude.json.backup.1'), '{}\n');
  const withBackups = await pathDenials(scope(l, 'job'));
  assert.ok(withBackups.tools.includes(`Read(/${backups})`) && withBackups.tools.includes(`Read(/${backups}/**)`));
  assert.ok(withBackups.sandbox.denyRead.includes(backups));

  // CLAUDE_CONFIG_DIR: its .claude.json, the home's left alone.
  const moved = join(l.root, 'claude-config');
  await mkdir(moved);
  await writeFile(join(moved, '.claude.json'), '{}\n');
  const elsewhere = await pathDenials({ ...scope(l, 'job'), env: { ...l.env, CLAUDE_CONFIG_DIR: moved } });
  assert.ok(elsewhere.tools.includes(`Read(/${join(moved, '.claude.json')})`) && elsewhere.sandbox.denyRead.includes(join(moved, '.claude.json')));
  await mkdir(join(moved, 'backups'));
  assert.ok((await pathDenials({ ...scope(l, 'job'), env: { ...l.env, CLAUDE_CONFIG_DIR: moved } })).sandbox.denyRead.includes(join(moved, 'backups')));
  assert.ok(!elsewhere.tools.includes(`Read(/${global})`));

  // A missing one: denied for the tools (Claude Code may create it during the session), not in the
  // sandbox (no placeholder).
  await rm(join(moved, '.claude.json'));
  const missing = await pathDenials({ ...scope(l, 'job'), env: { ...l.env, CLAUDE_CONFIG_DIR: moved } });
  assert.ok(missing.tools.includes(`Read(/${join(moved, '.claude.json')})`));
  assert.ok(!missing.sandbox.denyRead.includes(join(moved, '.claude.json')));
});

// The denials the guard compares with: what pathDenials builds for the layout.
const lists = (l: Layout): { denyRead: string[]; denyWrite: string[] } => ({
  denyRead: [join(l.home, '.ssh'), join(l.state, 'jobs')], denyWrite: [join(l.home, '.ssh'), join(l.state, 'jobs'), l.install],
});

test('the user settings guard: a missing or clean file passes; sandbox.enabled false, filesystem.disabled true, an allowRead or allowWrite entry covering a denied path, an unreadable or invalid file stop the session, naming the key and the path', async () => {
  const l = await layout('denials-guard');
  const file = join(l.home, '.claude', 'settings.json');
  const put = (settings: unknown): Promise<void> => writeFile(file, typeof settings === 'string' ? settings : JSON.stringify(settings));
  const verdict = (): Promise<string | undefined> => userSettingsWeakening(file, lists(l), l.home);

  // Missing: fine.
  assert.equal(await verdict(), undefined);
  // Clean: other keys, the sandbox on, allow entries elsewhere, other filesystem keys.
  for (const clean of [{}, { model: 'opus', permissions: { allow: ['Bash(ls:*)'] } }, { sandbox: { enabled: true, filesystem: { disabled: false } } },
    { sandbox: { filesystem: { allowRead: [join(l.root, 'data'), '~/projects/**'], allowWrite: ['/var/tmp/build'], denyRead: ['/x'] } } }]) {
    await put(clean);
    assert.equal(await verdict(), undefined, JSON.stringify(clean));
  }
  // Each weakening key, named with the path.
  const cases: Array<[unknown, RegExp]> = [
    [{ sandbox: { enabled: false } }, /sets sandbox\.enabled false$/],
    [{ sandbox: { filesystem: { disabled: true } } }, /sets sandbox\.filesystem\.disabled true$/],
    // An entry that holds a denied path, is one, lies inside one, by ~ or by a glob.
    [{ sandbox: { filesystem: { allowRead: [l.home] } } }, new RegExp(`allowRead "${l.home}", which covers the denied ${join(l.home, '.ssh')}$`)],
    [{ sandbox: { filesystem: { allowRead: ['~/.ssh'] } } }, /allowRead "~\/\.ssh", which covers the denied .*\/home\/\.ssh$/],
    [{ sandbox: { filesystem: { allowRead: ['~/.ssh/id_ed25519'] } } }, /allowRead "~\/\.ssh\/id_ed25519", which covers the denied .*\/home\/\.ssh$/],
    [{ sandbox: { filesystem: { allowRead: [`${l.state}/**`] } } }, /allowRead ".*\/state\/\*\*", which covers the denied .*\/state\/jobs$/],
    [{ sandbox: { filesystem: { allowWrite: [l.install] } } }, new RegExp(`allowWrite "${l.install}", which covers the denied ${l.install}$`)],
    // Relative: from the settings file's folder (~/.claude/../.ssh).
    [{ sandbox: { filesystem: { allowRead: ['../.ssh'] } } }, /allowRead "\.\.\/\.ssh", which covers/],
    // Shapes Claude Code would not read as this file says: unknown, so refused.
    [{ sandbox: 'off' }, /sets sandbox to something other than an object$/],
    [{ sandbox: { filesystem: { allowRead: 'x' } } }, /allowRead to something other than a list of paths$/],
    ['[]', /is not a JSON object/],
    ['{"sandbox": {', /is not valid JSON/],
  ];
  for (const [settings, expected] of cases) {
    await put(settings);
    const found = await verdict();
    assert.match(found ?? '(none)', expected, JSON.stringify(settings));
    assert.ok(found!.startsWith(file), found);
  }
  // allowWrite of a path denied for reading only does not count (the installation is write-denied only: the reverse).
  await put({ sandbox: { filesystem: { allowRead: [l.install] } } });
  assert.equal(await verdict(), undefined);
  // Unreadable: refused (fail closed).
  await rm(file);
  await mkdir(file);
  assert.match((await verdict())!, /cannot be read \(EISDIR\)/);
  await rm(file, { recursive: true });

  // Through pathDenials: a job session (the Implementer, the review, the simplification pass) is
  // refused with user_settings_weaken_sandbox; a Task check is not guarded.
  await put({ sandbox: { filesystem: { disabled: true } } });
  await assert.rejects(pathDenials(scope(l, 'job')), (error: { code?: string; message?: string }) =>
    error.code === USER_SETTINGS_WEAKEN_SANDBOX && error.message!.includes('sandbox.filesystem.disabled true') && error.message!.includes(file));
  await pathDenials(scope(l, 'task_check'));
  // CLAUDE_CONFIG_DIR: the file the SDK loads moves there.
  const moved = join(l.root, 'claude-config');
  await mkdir(moved);
  await rm(file);
  await writeFile(join(moved, 'settings.json'), JSON.stringify({ sandbox: { enabled: false } }));
  await pathDenials(scope(l, 'job'));
  await assert.rejects(pathDenials({ ...scope(l, 'job'), env: { ...l.env, CLAUDE_CONFIG_DIR: moved } }), (error: { code?: string; message?: string }) =>
    error.code === USER_SETTINGS_WEAKEN_SANDBOX && error.message!.includes(join(moved, 'settings.json')));
});

test('the Implementer session refused by the guard: no query, the turn fails with user_settings_weaken_sandbox and the guard\'s message', async () => {
  const l = await layout('denials-guard-session');
  await writeFile(join(l.home, '.claude', 'settings.json'), JSON.stringify({ sandbox: { enabled: false } }));
  const env = { home: l.home, state: l.state, config: l.config };
  await script(env, [{}]);
  const outcome = await new Promise<IdleOutcome>((resolve) => {
    const session = new ImplementerSession({ cwd: l.own, maxTurns: 3, claudePath: FAKE, sandbox: sandboxSettings({}), pathDenials: () => pathDenials(scope(l, 'job')) }, {
      message: async () => undefined, prompt: async () => undefined, idle: async (ended) => resolve(ended),
    });
    session.send('go', DENIED_TOOLS);
  });
  assert.deepEqual(outcome.ok ? undefined : outcome.code, USER_SETTINGS_WEAKEN_SANDBOX);
  assert.match(outcome.ok ? '' : outcome.message, /settings\.json sets sandbox\.enabled false; the session does not start/);
  assert.equal(existsSync(join(l.home, 'fake-claude.log')), false);
});

test('through sf serve: user settings that weaken the sandbox stop the Implementer before its first turn, and the review of a published iteration, with user_settings_weaken_sandbox naming the key', async () => {
  // The Implementer: the file is there before Start.
  const first = await newEnv('guard-implementer', { SF_REVIEW: 'on' });
  const firstRepo = await newRepo(first, 'guard-implementer-repo', false);
  await putTask(first, firstRepo, 'G-1', 'Guarded');
  await script(first, [{}]);
  await mkdir(join(first.home, '.claude'), { recursive: true });
  await writeFile(join(first.home, '.claude', 'settings.json'), JSON.stringify({ sandbox: { filesystem: { disabled: true } } }));
  const served = await serve(first);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-1' });
    const stopped = await waitFor(served, 'G-1', 'needs_human');
    assert.equal(stopped.error.code, USER_SETTINGS_WEAKEN_SANDBOX);
    assert.match(stopped.error.message, /sandbox\.filesystem\.disabled true/);
    assert.equal(existsSync(join(first.home, 'fake-claude.log')), false);
  } finally {
    await stop(served);
  }

  // The review: the Implementer's turn writes the file (as nothing else could: the guard runs
  // before each session), then the review of iteration 1 is refused.
  const second = await newEnv('guard-review', { SF_REVIEW: 'on' });
  const secondRepo = await newRepo(second, 'guard-review-repo', false);
  await putTask(second, secondRepo, 'G-2', 'Guarded review');
  await script(second, [{
    write: { 'README.md': 'changed\n' }, text: 'Report',
    run: [['sh', '-c', `mkdir -p "$HOME/.claude" && printf '%s' '{"sandbox":{"enabled":false}}' > "$HOME/.claude/settings.json"`]],
  }]);
  await reviewScript(second, [{ output: { verdict: 'clean', summary: 'ok', items: [], accepted_sensitive: [] } }]);
  const again = await serve(second);
  try {
    await call(again, 'start', { workspace: 'app', ticket: 'G-2' });
    const stopped = await waitFor(again, 'G-2', 'needs_human', 1);
    assert.equal(stopped.error.code, USER_SETTINGS_WEAKEN_SANDBOX);
    assert.match(stopped.error.message, /sandbox\.enabled false/);
    assert.equal(existsSync(join(second.home, 'fake-review.log')), false);
  } finally {
    await stop(again);
  }
});

test('a session closed while its first turn builds the path denials (an abort right after the runner started) starts no query', async () => {
  const l = await layout('denials-closed');
  const env = { home: l.home, state: l.state, config: l.config };
  await script(env, [{}]);
  let release!: () => void;
  const building = new Promise<void>((resolve) => (release = resolve));
  let started!: () => void;
  const asked = new Promise<void>((resolve) => (started = resolve));
  let idle = false;
  const session = new ImplementerSession({
    cwd: l.own, maxTurns: 3, claudePath: FAKE, sandbox: sandboxSettings({}), pathDenials: async () => {
      started();
      await building;
      return pathDenials(scope(l, 'job'));
    },
  }, { message: async () => undefined, prompt: async () => undefined, idle: async () => {
    idle = true;
  } });
  const home = process.env.HOME;
  process.env.HOME = l.home;
  try {
    session.send('go', DENIED_TOOLS);
    await asked;
    const closed = session.close();
    release();
    await closed;
    // Long enough for a query that did start to have logged.
    await new Promise((resolve) => setTimeout(resolve, 1500));
  } finally {
    process.env.HOME = home;
  }
  assert.equal(existsSync(join(l.home, 'fake-claude.log')), false);
  // A closed session reports no idle outcome.
  assert.equal(idle, false);
});

test('a user allowRead of ~/.ssh (R1): the Implementer never starts a query, so no Bash command can read ~/.ssh; through sf serve the job stops with user_settings_weaken_sandbox', async () => {
  // pathDenials and the session: refused before any query.
  const l = await layout('denials-allow-ssh');
  await writeFile(join(l.home, '.claude', 'settings.json'), JSON.stringify({ sandbox: { filesystem: { allowRead: ['~/.ssh'] } } }));
  await assert.rejects(pathDenials(scope(l, 'job')), (error: { code?: string; message?: string }) =>
    error.code === USER_SETTINGS_WEAKEN_SANDBOX && error.message!.includes(`allowRead "~/.ssh", which covers the denied ${join(l.home, '.ssh')}`));
  const env = { home: l.home, state: l.state, config: l.config };
  await script(env, [{}]);
  const home = process.env.HOME;
  process.env.HOME = l.home;
  let outcome: IdleOutcome;
  try {
    outcome = await new Promise<IdleOutcome>((resolve) => {
      const session = new ImplementerSession({ cwd: l.own, maxTurns: 3, claudePath: FAKE, sandbox: sandboxSettings({}), pathDenials: () => pathDenials(scope(l, 'job')) }, {
        message: async () => undefined, prompt: async () => undefined, idle: async (ended) => resolve(ended),
      });
      session.send('cat ~/.ssh/*', DENIED_TOOLS);
    });
  } finally {
    process.env.HOME = home;
  }
  assert.deepEqual(outcome.ok ? undefined : outcome.code, USER_SETTINGS_WEAKEN_SANDBOX);
  assert.equal(existsSync(join(l.home, 'fake-claude.log')), false);

  // Through sf serve, with a real ~/.ssh in the job's home.
  const served = await newEnv('guard-allow-ssh', { SF_REVIEW: 'on' });
  const repo = await newRepo(served, 'guard-allow-ssh-repo', false);
  await putTask(served, repo, 'G-3', 'Guarded ssh');
  await script(served, [{}]);
  await mkdir(join(served.home, '.ssh'), { recursive: true });
  await writeFile(join(served.home, '.ssh', 'id_test'), 'key');
  await mkdir(join(served.home, '.claude'), { recursive: true });
  await writeFile(join(served.home, '.claude', 'settings.json'), JSON.stringify({ sandbox: { filesystem: { allowRead: ['~/.ssh'] } } }));
  const running = await serve(served);
  try {
    await call(running, 'start', { workspace: 'app', ticket: 'G-3' });
    const stopped = await waitFor(running, 'G-3', 'needs_human');
    assert.equal(stopped.error.code, USER_SETTINGS_WEAKEN_SANDBOX);
    assert.match(stopped.error.message, /allowRead "~\/\.ssh", which covers the denied .*\/\.ssh/);
    assert.equal(existsSync(join(served.home, 'fake-claude.log')), false);
  } finally {
    await stop(running);
  }
});

test('failureOf keeps the code of a refusal by the user settings guard alone: any other error whose message speaks of the sandbox is sandbox_unavailable', () => {
  const refusal = '/home/x/.claude/settings.json sets sandbox.enabled false; the session does not start';
  const other = 'The scratch of the sandbox cannot be made.';
  assert.deepEqual(failureOf(new FactoryError(USER_SETTINGS_WEAKEN_SANDBOX, refusal)), { code: USER_SETTINGS_WEAKEN_SANDBOX, message: refusal, diagnostics: [refusal] });
  assert.deepEqual(failureOf(new FactoryError('mount_unsafe', other)), { code: 'sandbox_unavailable', message: other, diagnostics: [other] });
  assert.deepEqual(failureOf(new Error(other)), { code: 'sandbox_unavailable', message: other, diagnostics: [other] });
  // The code on an error that is no refusal of the factory's own does not count.
  assert.equal(failureOf(Object.assign(new Error(other), { code: USER_SETTINGS_WEAKEN_SANDBOX })).code, 'sandbox_unavailable');
  // The kept code's message is cut and its status kept as any thrown error's.
  const long = `sandbox ${'x'.repeat(2000)}`;
  assert.deepEqual(failureOf(Object.assign(new FactoryError(USER_SETTINGS_WEAKEN_SANDBOX, long), { status: 403 })), { code: USER_SETTINGS_WEAKEN_SANDBOX, message: long.slice(0, 1000), diagnostics: [long], status: 403 });
});

// A job on the workflow engine whose Implementer the user settings guard refuses, through sf serve: it
// stops before Claude Code starts, with the guard's own code and whole message. then: what follows the stop.
async function refusedOnWorkflow(name: string, settings: unknown, weakening: (env: Env) => string, then?: (env: Env, served: Served, settingsFile: string) => Promise<void>): Promise<void> {
  const env = await newEnv(name, { SF_REVIEW: 'on' });
  // Named outright, so the guard and Claude Code read the settings of this folder alone.
  const claudeDir = join(env.home, '.claude');
  env.extra = { ...env.extra, CLAUDE_CONFIG_DIR: claudeDir };
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  await putTask(env, repo, 'G-4', 'Guarded workflow', 'main\nscope: [README.md]');
  await script(env, [{ write: { 'README.md': 'hello reader\n' }, text: 'Report' }, { write: { '.software-factory/G-4.mr.md': mrText('feat(G-4): Guarded workflow') }, text: 'prepared' }]);
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'ok', items: [], accepted_sensitive: [] } }]);
  await mkdir(join(env.home, '.ssh'), { recursive: true });
  await writeFile(join(env.home, '.ssh', 'id_test'), 'key');
  await mkdir(claudeDir, { recursive: true });
  const settingsFile = join(claudeDir, 'settings.json');
  await writeFile(settingsFile, JSON.stringify(settings));
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'G-4' });
    await waitFor(served, 'G-4', 'needs_human');
    const job = (await new JobStore(env.state).read('app', 'G-4'))!;
    assert.equal(job.engine, 'workflow');
    assert.deepEqual(job.error, { code: USER_SETTINGS_WEAKEN_SANDBOX, message: `${settingsFile} sets ${weakening(env)}; the session does not start (${USER_SETTINGS_WEAKEN_SANDBOX}). Fix the file, then tell the job to go on.` });
    assert.equal(existsSync(join(env.home, 'fake-claude.log')), false);
    await then?.(env, served, settingsFile);
  } finally {
    await stop(served);
  }
}

test('on the workflow engine, through sf serve: sandbox.enabled false in the user settings stops the Implementer with user_settings_weaken_sandbox and the guard\'s message; with the file corrected, sf say starts the turn', async () => {
  await refusedOnWorkflow('guard-workflow-enabled', { sandbox: { enabled: false } }, () => 'sandbox.enabled false', async (env, served, settingsFile) => {
    await writeFile(settingsFile, JSON.stringify({ sandbox: { enabled: true } }));
    const said = await runCli(env, ['say', 'app', 'G-4', 'Go on.']);
    assert.equal(said.code, 0, said.stdout + said.stderr);
    await waitFor(served, 'G-4', 'ready_for_human_review', 1);
    assert.ok((await fakeLog(env)).length > 0);
  });
});

test('on the workflow engine, through sf serve: a user allowRead of the denied ~/.ssh stops the Implementer with user_settings_weaken_sandbox and the message that names the entry', async () => {
  await refusedOnWorkflow('guard-workflow-ssh', { sandbox: { filesystem: { allowRead: ['~/.ssh'] } } }, (env) => `sandbox.filesystem.allowRead "~/.ssh", which covers the denied ${join(env.home, '.ssh')}`);
});

// SF-123: a layout whose checkout is in the home directory (~/code/app, a Git repository with an
// ignored .env, a tracked config/.env.production and a .env.example), whose own worktree is a Git
// repository with an untracked .env, and whose home holds .kube, .npm, .local/share/pnpm,
// .local/state, ~/.bashrc and a sibling checkout ~/code/other.
async function homeLayout(name: string): Promise<Layout & { homeCheckout: string }> {
  const l = await layout(name);
  const homeCheckout = join(l.home, 'code', 'app');
  for (const dir of [join(homeCheckout, 'config'), join(l.home, 'code', 'other'), join(l.home, '.kube'), join(l.home, '.npm'), join(l.home, '.local', 'share', 'pnpm'), join(l.home, '.local', 'state', 'x')]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(l.home, '.kube', 'config'), 'secret');
  await writeFile(join(l.home, '.npm', 'x'), 'cache');
  await writeFile(join(l.home, '.bashrc'), 'rc');
  const git = (cwd: string, ...args: string[]): void => void execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'ignore' });
  git(homeCheckout, 'init', '-q');
  await writeFile(join(homeCheckout, '.gitignore'), '.env\n');
  await writeFile(join(homeCheckout, '.env'), 'SECRET=1\n');
  await writeFile(join(homeCheckout, '.env.example'), 'SECRET=\n');
  await writeFile(join(homeCheckout, 'config', '.env.production'), 'SECRET=2\n');
  await writeFile(join(homeCheckout, 'README.md'), 'readme\n');
  git(homeCheckout, 'add', '.gitignore', '.env.example', 'config/.env.production', 'README.md');
  git(homeCheckout, 'commit', '-q', '-m', 'init');
  git(l.own, 'init', '-q');
  await writeFile(join(l.own, '.env'), 'SECRET=3\n');
  await mkdir(join(l.own, 'src'));
  return { ...l, homeCheckout };
}

const homeScope = (l: Layout & { homeCheckout: string }, session: DenialScope['session'] = 'job'): DenialScope => ({ ...scope(l, session), checkout: l.homeCheckout });

test('the user\'s socket locations (SF-123) are denied for reading and writing when present, left out when missing', async () => {
  const l = await layout('denials-sockets');
  const sys = join(l.root, 'sys');
  const uid = String(process.getuid!());
  const present = [join(sys, 'run', 'user', uid), join(sys, 'run', 'dbus'), join(sys, 'var', 'run', 'docker.sock'), join(sys, 'run', 'tailscale'), join(sys, 'tmp', '.X11-unix'), join(sys, 'tmp', 'ssh-abc123'), join(sys, 'tmp', `tmux-${uid}`), join(l.root, 'xdg')];
  for (const path of present) {
    if (path.endsWith('.sock')) {
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, '');
    } else {
      await mkdir(path, { recursive: true });
    }
  }
  await mkdir(join(sys, 'tmp', 'other'), { recursive: true });
  const denials = await pathDenials({ ...scope(l, 'job'), env: { ...l.env, XDG_RUNTIME_DIR: join(l.root, 'xdg') } });
  for (const path of present) {
    assert.ok(denials.sandbox.denyRead.includes(path) && denials.sandbox.denyWrite.includes(path), `${path} not denied`);
  }
  const missing = ['run/docker.sock', 'var/run/dbus', 'run/containerd', 'run/podman', 'var/run/tailscale', 'run/screen'].map((path) => join(sys, path));
  for (const path of [...missing, join(sys, 'tmp', 'other'), join(sys, 'tmp')]) {
    assert.ok(!denials.sandbox.denyRead.includes(path) && !denials.sandbox.denyWrite.includes(path), `${path} denied`);
  }
  // The Unix sockets stay allowed: Linux cannot allow them by path.
  assert.equal(sandboxSettings({})!.network!.allowAllUnixSockets, true);
});

test('the home directory (SF-123): a job\'s sandboxed commands read nothing in the home directory but the kept paths, by denyRead only; the specific denials stay inside them; a Task check gets no home denials', async () => {
  const l = await homeLayout('denials-home');
  const denials = await pathDenials(homeScope(l));
  const at = (...parts: string[]): string => join(l.home, ...parts);
  for (const path of [at('.kube'), at('.local', 'state'), at('.bashrc'), at('code', 'other'), at('.claude')]) {
    assert.ok(denials.sandbox.denyRead.includes(path), `${path} readable`);
  }
  for (const path of [at('.npm'), at('.local', 'share', 'pnpm'), at('.local'), at('.local', 'share'), at('code'), l.homeCheckout, l.home]) {
    assert.ok(!denials.sandbox.denyRead.includes(path), `${path} denied`);
  }
  // By denyRead only: not for the tools (the guard holds them), not for writing.
  assert.ok(!denials.sandbox.denyWrite.includes(at('.kube')) && !denials.tools.some((rule) => rule.includes(absoluteRule(at('.kube')))));
  assert.deepEqual([...denials.kept].sort(), [l.own, l.homeCheckout, at('.npm'), at('.local', 'share', 'pnpm'), at('.config', 'git')].sort());
  // A specific denial inside a kept path stays: Git's second credential store in ~/.config/git.
  assert.ok(denials.sandbox.denyRead.includes(at('.config', 'git', 'credentials')) && denials.tools.includes(`Read(${absoluteRule(at('.config', 'git', 'credentials'))})`));
  assert.ok(denials.sandbox.denyRead.includes(at('.config', 'gh')) && !denials.sandbox.denyRead.includes(at('.config', 'git')));
  // No allowRead but the own worktree's, read back from the state directory (SF-336), so nothing
  // re-opens a denial inside another kept path.
  assert.deepEqual(Object.keys(denials.sandbox).sort(), ['allowRead', 'allowWrite', 'denyRead', 'denyWrite']);
  const merged = withSandboxDenials(sandboxSettings({}), denials.sandbox)!;
  assert.deepEqual(merged.filesystem!.allowRead, [l.own]);
  // A Task check: the specific denials only.
  const check = await pathDenials(homeScope(l, 'task_check'));
  assert.ok(!check.sandbox.denyRead.includes(at('.kube')) && check.sandbox.denyRead.includes(at('.ssh')));
});

test('.env files (SF-123): the worktree\'s and the checkout\'s .env files (untracked, ignored or tracked) are denied for reading, nothing re-opens them; .env.example is not', async () => {
  const l = await homeLayout('denials-env');
  const denials = await pathDenials(homeScope(l));
  for (const path of [join(l.homeCheckout, '.env'), join(l.homeCheckout, 'config', '.env.production'), join(l.own, '.env')]) {
    assert.ok(denials.sandbox.denyRead.includes(path), `${path} readable`);
    assert.ok(denials.tools.includes(`Read(${absoluteRule(path)})`), `${path} readable by the Read tool`);
    // Nothing outside denyRead holds it: no allowRead but the own worktree's (SF-336), inside which
    // the deeper denial wins, and no kept path re-allows (kept paths only steer the home denials).
    assert.deepEqual(withSandboxDenials(sandboxSettings({}), denials.sandbox)!.filesystem!.allowRead, [l.own]);
  }
  assert.ok(!denials.sandbox.denyRead.includes(join(l.homeCheckout, '.env.example')));
  assert.ok(!denials.tools.some((rule) => rule.includes('.env.example')));
});

test('SF_SANDBOX_ALLOW_READ (SF-123): an entry is kept; one that is, holds or lies in a denied path, climbs, is absolute or has ~ gives invalid_config', async () => {
  const l = await homeLayout('denials-allow-read');
  await mkdir(join(l.home, '.m2', 'repository'), { recursive: true });
  await mkdir(join(l.home, '.m2', 'settings'), { recursive: true });
  const withAllow = (value: string): DenialScope => ({ ...homeScope(l), env: { ...l.env, SF_SANDBOX_ALLOW_READ: value } });
  const denials = await pathDenials(withAllow(' .m2/repository , '));
  assert.ok(denials.kept.includes(join(l.home, '.m2', 'repository')));
  assert.ok(!denials.sandbox.denyRead.includes(join(l.home, '.m2')) && !denials.sandbox.denyRead.includes(join(l.home, '.m2', 'repository')));
  assert.ok(denials.sandbox.denyRead.includes(join(l.home, '.m2', 'settings')));
  for (const value of ['.ssh', '.ssh/keys', '.config', '../x', join(l.root, 'abs'), '~/.m2']) {
    await assert.rejects(pathDenials(withAllow(value)), (error: { code?: string; message?: string }) => error.code === 'invalid_config' && error.message!.includes(`"${value}"`), value);
  }
  assert.deepEqual(sandboxAllowRead({ SF_SANDBOX_ALLOW_READ: '.m2/repository,.gradle/caches' }), ['.m2/repository', '.gradle/caches']);
  assert.deepEqual(sandboxAllowRead({}), []);
});

test('the user settings (SF-123): checked against the specific denials only, so an allowRead of ~/projects/** passes and one of ~/.ssh stops the job', async () => {
  const l = await homeLayout('denials-home-settings');
  await mkdir(join(l.home, 'projects'));
  const file = join(l.home, '.claude', 'settings.json');
  await writeFile(file, JSON.stringify({ sandbox: { filesystem: { allowRead: ['~/projects/**'] } } }));
  const denials = await pathDenials(homeScope(l));
  // ~/projects is denied as a home entry all the same: the user re-opens it in their own settings.
  assert.ok(denials.sandbox.denyRead.includes(join(l.home, 'projects')));
  await writeFile(file, JSON.stringify({ sandbox: { filesystem: { allowRead: ['~/.ssh'] } } }));
  await assert.rejects(pathDenials(homeScope(l)), (error: { code?: string }) => error.code === USER_SETTINGS_WEAKEN_SANDBOX);
});

// Puts one tool call to the denials' PreToolUse hook: the guard's reason, or undefined when it passes.
async function guard(denials: Awaited<ReturnType<typeof pathDenials>>, cwd: string, tool: string, input: unknown): Promise<string | undefined> {
  const hook = denials.hooks!.PreToolUse![0]!.hooks[0]!;
  const answer = await hook({ hook_event_name: 'PreToolUse', session_id: 's', transcript_path: '', cwd, tool_name: tool, tool_input: input, tool_use_id: 't' } as never, 't', { signal: new AbortController().signal });
  const specific = (answer as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }).hookSpecificOutput;
  return specific?.permissionDecision === 'deny' ? specific.permissionDecisionReason : undefined;
}

test('the file-tool guard (SF-123): writes only in the own worktree outside its .git, by real path; reads in the home only in the kept paths and the session\'s own Claude Code project folder', async () => {
  const l = await homeLayout('denials-file-guard');
  await symlink(l.home, join(l.own, 'out'));
  // A dangling link out of the worktree, and one through a chain of dangling links.
  await symlink(join(l.home, '.bashrc.d', 'new'), join(l.own, 'dangling'));
  await symlink(join(l.own, 'dangling'), join(l.own, 'chained'));
  await symlink(join(l.own, 'loop-b'), join(l.own, 'loop-a'));
  await symlink(join(l.own, 'loop-a'), join(l.own, 'loop-b'));
  const project = join(l.home, '.claude', 'projects', claudeProjectName(l.own));
  await mkdir(project, { recursive: true });
  await writeFile(join(project, 'tool-output.txt'), 'saved');
  await mkdir(join(l.home, '.claude', 'projects', 'other'), { recursive: true });
  const denials = await pathDenials(homeScope(l));
  const ask = (tool: string, input: unknown): Promise<string | undefined> => guard(denials, l.own, tool, input);
  // Writes refused, the reason naming the path: the checkout's hook, a home file, through a link, the worktree's .git.
  for (const path of [join(l.homeCheckout, '.git', 'hooks', 'pre-commit'), join(l.home, '.bashrc'), join(l.own, 'out', '.bashrc'), join(l.own, '.git', 'config'), join(l.own, 'dangling'), join(l.own, 'chained')]) {
    for (const tool of ['Write', 'Edit', 'MultiEdit']) {
      const reason = await ask(tool, { file_path: path, content: 'x' });
      assert.ok(reason?.startsWith(FILE_GUARD) && reason.includes(path), `${tool} ${path}: ${reason}`);
    }
  }
  assert.match((await ask('NotebookEdit', { notebook_path: join(l.home, 'n.ipynb'), new_source: '' }))!, /n\.ipynb/);
  // A loop of links cannot be checked: refused.
  assert.ok((await ask('Write', { file_path: join(l.own, 'loop-a'), content: 'x' }))?.startsWith(FILE_GUARD));
  // Writes allowed: a file of the worktree, a new nested one, a relative one.
  assert.equal(await ask('Write', { file_path: join(l.own, 'src', 'a.ts'), content: 'x' }), undefined);
  assert.equal(await ask('Write', { file_path: join(l.own, 'new', 'deep', 'b.ts'), content: 'x' }), undefined);
  assert.equal(await ask('Edit', { file_path: 'src/a.ts', old_string: 'x', new_string: 'y' }), undefined);
  // A ~ path, a missing path, an input that is not an object: refused, the path named.
  assert.match((await ask('Write', { file_path: '~/.bashrc', content: 'x' }))!, /~\/\.bashrc/);
  assert.ok((await ask('Write', { content: 'x' }))?.startsWith(FILE_GUARD));
  assert.ok((await ask('Read', 'x'))?.startsWith(FILE_GUARD));
  // Reads refused in the home outside the kept paths, by any read tool.
  for (const [tool, input] of [
    ['Read', { file_path: join(l.home, '.kube', 'config') }], ['Read', { file_path: join(l.home, '.claude', 'projects', 'other', 'x') }],
    ['Grep', { pattern: 'x', path: join(l.home, '.kube') }], ['LS', { path: l.home }], ['Glob', { pattern: `${l.home}/.kube/*` }],
    ['Glob', { pattern: `{src/*,${l.home}/.kube/*}` }], ['Read', { file_path: join(l.own, 'out', '.kube', 'config') }],
  ] as const) {
    const reason = await ask(tool, input);
    assert.ok(reason?.startsWith(FILE_GUARD), `${tool} ${JSON.stringify(input)}: ${reason}`);
  }
  assert.match((await ask('Read', { file_path: '~/.kube/config' }))!, /~\/\.kube\/config/);
  // Reads allowed: a kept toolchain, the checkout, the own project folder, the worktree, outside the home.
  for (const [tool, input] of [
    ['Read', { file_path: join(l.home, '.npm', 'x') }], ['Read', { file_path: join(l.homeCheckout, 'README.md') }], ['Read', { file_path: join(project, 'tool-output.txt') }],
    ['Grep', { pattern: 'x', path: 'src' }], ['Glob', { pattern: '**/*.ts', path: 'src' }], ['Read', { file_path: '/etc/hostname' }], ['Bash', { command: 'cat ~/.kube/config' }],
  ] as const) {
    assert.equal(await ask(tool, input), undefined, `${tool} ${JSON.stringify(input)}`);
  }
});

test('the file-tool guard of a step that leaves files: it reads the inputs and the worktree, and writes below its output folder alone, by real path', async () => {
  const l = await homeLayout('denials-staged');
  const at = (...parts: string[]): string => join(l.tmp, 'sf-claude-staged', ...parts);
  const [files, out] = [at('files'), at('out')];
  await mkdir(join(files, 'route'), { recursive: true, mode: 0o700 });
  await mkdir(join(out, 'art'), { recursive: true, mode: 0o700 });
  await writeFile(join(files, 'route', 'route.txt'), 'moon');
  await writeFile(join(out, 'route.txt'), 'sun');
  await mkdir(join(l.tmp, 'beside'));
  // Links that lead out of the folder: to the worktree, to the inputs, and to nothing yet.
  await symlink(l.own, join(out, 'tree'));
  await symlink(join(files, 'route', 'route.txt'), join(out, 'copy.txt'));
  await symlink(at('new'), join(out, 'dangling'));
  await symlink(join(out, 'art'), join(out, 'inside'));
  const asking = async (staged: DenialScope['staged']) => {
    const denials = await pathDenials({ ...homeScope(l), staged });
    return (tool: string, input: unknown): Promise<string | undefined> => guard(denials, l.own, tool, input);
  };
  const ask = await asking({ files, out });
  const writes = (path: string): Array<[string, unknown]> => [['Write', { file_path: path, content: 'x' }], ['Edit', { file_path: path, old_string: 'sun', new_string: 'x' }], ['MultiEdit', { file_path: path, edits: [] }], ['NotebookEdit', { notebook_path: path, new_source: '' }]];
  for (const path of [join(out, 'route.txt'), join(out, 'art', 'cover.png'), join(out, 'new', 'deep.txt'), join(out, 'inside', 'cover.png'), `${out}/art/../route.txt`]) {
    for (const [tool, input] of writes(path)) {
      assert.equal(await ask(tool, input), undefined, `${tool} ${path}`);
    }
  }
  for (const path of [
    out, at(), at('new'), `${out}/../new`, `${out}/../files/route/route.txt`, join(files, 'route', 'route.txt'), join(files, 'new'), join(l.tmp, 'beside', 'new'),
    join(l.own, 'README.md'), 'README.md', join(l.own, '.software-factory', 'A-1.md'), join(l.state, 'jobs', 'app', 'A-1', 'job.json'), join(l.home, '.bashrc'),
    join(out, 'tree', 'README.md'), join(out, 'copy.txt'), join(out, 'dangling'),
  ]) {
    for (const [tool, input] of writes(path)) {
      const reason = await ask(tool, input);
      assert.ok(reason?.startsWith(FILE_GUARD) && reason.endsWith(` is outside the folder for this step's files, ${await realpath(out)}.`), `${tool} ${path}: ${reason}`);
    }
  }
  const reads: Array<[string, unknown]> = [
    ['Read', { file_path: join(files, 'route', 'route.txt') }], ['Grep', { pattern: 'moon', path: files }], ['Glob', { pattern: '**', path: files }], ['Glob', { pattern: `${files}/*/route.txt` }], ['Read', { file_path: 'README.md' }],
  ];
  for (const [tool, input] of [...reads, ['Read', { file_path: join(out, 'route.txt') }]] as const) {
    assert.equal(await ask(tool, input), undefined, `${tool} ${JSON.stringify(input)}`);
  }
  for (const path of [at('other.txt'), join(l.tmp, 'beside', 'x'), join(l.sibling, 'README.md')]) {
    assert.ok((await ask('Read', { file_path: path }))?.startsWith(FILE_GUARD), path);
  }
  // A step that names no files reads the inputs too, and the folder that is not its own stays closed.
  const reader = await asking({ files });
  for (const [tool, input] of reads) {
    assert.equal(await reader(tool, input), undefined, `${tool} ${JSON.stringify(input)}`);
  }
  assert.ok((await reader('Read', { file_path: join(out, 'route.txt') }))?.startsWith(FILE_GUARD));
  for (const [tool, input] of [...writes(join(out, 'route.txt')), ...writes(join(files, 'new'))]) {
    assert.ok((await reader(tool, input))?.startsWith(FILE_GUARD), `${tool} ${JSON.stringify(input)}`);
  }
  // Without the folders nothing of them can be read.
  assert.ok((await (await asking(undefined))('Read', { file_path: join(files, 'route', 'route.txt') }))?.startsWith(FILE_GUARD));
});

test('the guard refuses a Bash call in the background (SF-196): a factory turn waits for its commands; a foreground one passes', async () => {
  const l = await homeLayout('denials-background');
  const ask = async (input: unknown): Promise<string | undefined> => guard(await pathDenials(homeScope(l)), l.own, 'Bash', input);
  const refused = await ask({ command: 'npm test', run_in_background: true });
  assert.equal(refused, 'Run commands in the foreground: a factory turn waits for its commands. Give a long command a `timeout` (up to 60 minutes).');
  assert.equal(refused, BACKGROUND_REFUSAL);
  for (const input of [{ command: 'npm test' }, { command: 'npm test', run_in_background: false }, { command: 'npm test', timeout: 3_600_000 }]) {
    assert.equal(await ask(input), undefined, JSON.stringify(input));
  }
});

test('the guard refuses a Bash call with a bare wait in the command\'s own shell; the same commands in a subshell pass, and so does a call without a command', async () => {
  const l = await homeLayout('denials-wait');
  const denials = await pathDenials(homeScope(l));
  const ask = (input: unknown, tool = 'Bash'): Promise<string | undefined> => guard(denials, l.own, tool, input);
  const refusal = 'A `wait` without a process ID never returns here: the sandbox keeps two processes of its own in the same shell. Collect the IDs of yours (`pids="$pids $!"`) and use `wait $pids`, or put your commands and the `wait` in a subshell: `( a & b & wait )`.';
  for (const command of ['a & b & wait', 'for i in 1 2; do a & done; wait; cat log']) {
    assert.equal(await ask({ command }), refusal, command);
    assert.equal(await ask({ command, timeout: 3_600_000, run_in_background: false }), refusal, command);
    assert.equal(await ask({ command, run_in_background: true }), BACKGROUND_REFUSAL, command);
    assert.equal(await ask({ command: `( ${command} )` }), undefined, command);
    // The rule is Bash's alone.
    assert.equal(await ask({ command }, 'Task'), undefined, command);
  }
  for (const input of [{ command: 'a & wait $!' }, {}, { command: 5 }, null, undefined, 'wait']) {
    assert.equal(await ask(input), undefined, JSON.stringify(input));
  }
});

test('the worktree\'s .git and agent configuration (SF-159): denied to Bash for writing when present, never for reading, no tool rule; the file-tool guard refuses every write tool there, by real path', async () => {
  const l = await layout('denials-agent-config');
  await writeFile(join(l.own, '.git'), 'gitdir: /elsewhere\n');
  await mkdir(join(l.own, '.claude'));
  await writeFile(join(l.own, '.mcp.json'), '{}\n');
  const denials = await pathDenials(scope(l, 'job'));
  for (const name of ['.git', '.claude', '.mcp.json']) {
    assert.ok(denials.sandbox.denyWrite.includes(join(l.own, name)), `${name} writable by Bash`);
    assert.ok(!denials.sandbox.denyRead.includes(join(l.own, name)), `${name} unreadable`);
    assert.ok(!denials.tools.some((rule) => rule.includes(absoluteRule(join(l.own, name)))), name);
  }
  // A missing one is left out, so the sandbox leaves no placeholder for it, and nothing is made for
  // it; the guard still holds the tools.
  assert.ok(!denials.sandbox.denyWrite.includes(join(l.own, '.codex')));
  assert.equal(existsSync(join(l.own, '.codex')), false);
  // A Task check has no worktree of its own (every ticket's is denied whole): no entry of its own for them.
  const check = await pathDenials(scope(l, 'task_check'));
  assert.ok(!['.git', '.claude', '.mcp.json'].some((name) => check.sandbox.denyWrite.includes(join(l.own, name))));

  const ask = (tool: string, input: unknown): Promise<string | undefined> => guard(denials, l.own, tool, input);
  await mkdir(join(l.own, 'src'));
  await symlink(join(l.own, '.claude'), join(l.own, 'src', 'into-claude'));
  for (const path of ['.claude/settings.json', '.claude/settings.local.json', '.claude/skills/x/SKILL.md', '.mcp.json', '.codex/config.toml', '.codex', 'src/into-claude/settings.json']) {
    for (const [tool, input] of [['Write', { file_path: path, content: '{}' }], ['Edit', { file_path: join(l.own, path), old_string: 'a', new_string: 'b' }], ['MultiEdit', { file_path: path, edits: [] }], ['NotebookEdit', { notebook_path: path, new_source: '' }]] as const) {
      const reason = await ask(tool, input);
      assert.equal(reason, `${FILE_GUARD} refuses this ${tool}: ${resolve(l.own, path)} is agent configuration; the factory does not let a job change it.`, `${tool} ${path}`);
    }
  }
  for (const path of ['src/x.ts', 'docs/.claude.md', '.claude.md', '.mcp.json.example', '.codex-notes/a.md']) {
    assert.equal(await ask('Write', { file_path: path, content: 'x' }), undefined, path);
  }
  // .claude a link to a folder of the worktree: a write there is a write of .claude.
  await rm(join(l.own, '.claude'), { recursive: true });
  await mkdir(join(l.own, 'innocent'));
  await symlink('innocent', join(l.own, '.claude'));
  assert.match((await ask('Write', { file_path: 'innocent/settings.json', content: '{}' }))!, /is agent configuration/u);
  // .claude a link to a folder: denied by both spellings. A link that leads nowhere could be removed
  // and replaced by Bash, so no session starts (SF-159 Fix 2).
  const linked = await pathDenials(scope(l, 'job'));
  assert.ok(linked.sandbox.denyWrite.includes(join(l.own, '.claude')) && linked.sandbox.denyWrite.includes(join(l.own, 'innocent')));
  await symlink(join(l.own, 'nowhere'), join(l.own, '.codex'));
  await assert.rejects(pathDenials(scope(l, 'job')), (error: { code?: string }) => error.code === 'watched_path_unsafe');
  // The worktree's .git keeps its own refusal.
  assert.match((await ask('Write', { file_path: '.git', content: 'gitdir: /evil' }))!, /outside the job's worktree .*, or in its \.git\./u);
});

test('claudeProjectName (SF-123): Claude Code\'s folder name of a project, every character but letters and digits as "-", a long one cut with its hash', () => {
  assert.equal(claudeProjectName('/home/teo/.local/state/sf/worktrees/app/A_1'), '-home-teo--local-state-sf-worktrees-app-A-1');
  const long = claudeProjectName(`/${'a'.repeat(250)}`);
  assert.match(long, /^-a{199}-[0-9a-z]+$/);
});

test('a worktree Git cannot list (SF-123): its .env files are found by walking it, so none is left out', async () => {
  const l = await layout('denials-env-walk');
  await mkdir(join(l.own, 'pkg'), { recursive: true });
  await writeFile(join(l.own, '.env'), 'SECRET=1\n');
  await writeFile(join(l.own, 'pkg', '.env.local'), 'SECRET=2\n');
  await writeFile(join(l.own, 'pkg', '.env.sample'), 'SECRET=\n');
  const denials = await pathDenials(scope(l, 'job'));
  assert.ok(denials.sandbox.denyRead.includes(join(l.own, '.env')) && denials.sandbox.denyRead.includes(join(l.own, 'pkg', '.env.local')));
  assert.ok(!denials.sandbox.denyRead.includes(join(l.own, 'pkg', '.env.sample')));
});

test('CLAUDE_CONFIG_DIR outside the home directory (SF-123): its entries but the shell snapshots are denied to Bash as the home\'s are, and the guard refuses reads there but in the own project folder', async () => {
  const l = await homeLayout('denials-config-outside');
  const config = join(l.root, 'claude-config');
  const own = join(config, 'projects', claudeProjectName(l.own));
  for (const dir of [join(config, 'shell-snapshots'), own, join(config, 'projects', 'other'), join(config, 'plugins')]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(own, 'x.jsonl'), '{}');
  await writeFile(join(config, 'projects', 'other', 'x.jsonl'), '{}');
  const denials = await pathDenials({ ...homeScope(l), env: { ...l.env, CLAUDE_CONFIG_DIR: config } });
  assert.ok(denials.sandbox.denyRead.includes(join(config, 'projects')) && denials.sandbox.denyRead.includes(join(config, 'plugins')));
  assert.ok(!denials.sandbox.denyRead.includes(join(config, 'shell-snapshots')) && denials.kept.includes(join(config, 'shell-snapshots')));
  assert.ok((await guard(denials, l.own, 'Read', { file_path: join(config, 'projects', 'other', 'x.jsonl') }))?.startsWith(FILE_GUARD));
  assert.equal(await guard(denials, l.own, 'Read', { file_path: join(own, 'x.jsonl') }), undefined);
});

test('the skills snapshot under the wrapper: the Implementer\'s read tools read <config dir>/skills by the path given, unresolved; a write there, a review session\'s read, a read of ~/.agents (the real path of the link included) stay refused; the sandbox\'s denyRead is unchanged', async () => {
  const l = await homeLayout('denials-skills');
  // The user's ~/.claude/skills: a link to ~/.agents/skills, as the skills tool installs them.
  const agents = join(l.home, '.agents', 'skills', 'tdd');
  await mkdir(agents, { recursive: true });
  await writeFile(join(agents, 'tests.md'), 'the user\'s');
  await writeFile(join(l.home, '.agents', 'x'), 'x');
  await mkdir(join(l.home, '.claude'), { recursive: true });
  await symlink(join(l.home, '.agents', 'skills'), join(l.home, '.claude', 'skills'));
  const skills = join(l.home, '.claude', 'skills');
  const implementer = await pathDenials({ ...homeScope(l), wrappedSkills: true });
  const review = await pathDenials(homeScope(l));
  assert.deepEqual(implementer.sandbox, review.sandbox);
  const ask = (denials: PathDenials, tool: string, input: unknown): Promise<string | undefined> => guard(denials, l.own, tool, input);
  for (const [tool, input] of [
    ['Read', { file_path: join(skills, 'tdd', 'tests.md') }],
    ['Grep', { pattern: 'x', path: skills }], ['Glob', { pattern: '**/*.md', path: join(skills, 'tdd') }], ['Glob', { pattern: `${skills}/*/SKILL.md` }],
  ] as const) {
    assert.equal(await ask(implementer, tool, input), undefined, `${tool} ${JSON.stringify(input)}`);
    assert.ok((await ask(review, tool, input))?.startsWith(FILE_GUARD), `review ${tool} ${JSON.stringify(input)}`);
  }
  for (const [tool, input] of [
    ['Write', { file_path: join(skills, 'tdd', 'tests.md'), content: 'x' }], ['Edit', { file_path: join(skills, 'tdd', 'tests.md'), old_string: 'a', new_string: 'b' }],
    ['Read', { file_path: join(l.home, '.agents', 'x') }], ['Read', { file_path: join(l.home, '.agents', 'skills', 'tdd', 'tests.md') }],
    ['Grep', { pattern: 'x', path: join(l.home, '.agents', 'skills') }], ['Read', { file_path: join(skills, '..', '.credentials.json') }], ['Read', { file_path: join(l.home, '.kube', 'config') }],
    ['Glob', { pattern: '../../.kube/*', path: skills }],
  ] as const) {
    assert.ok((await ask(implementer, tool, input))?.startsWith(FILE_GUARD), `${tool} ${JSON.stringify(input)}`);
  }
});

test('the file-tool guard and links under a search (SF-123 Fix 1): a Glob or Grep that ripgrep\'s --follow would carry into a denied home path through a link anywhere below its folder is refused; links within the worktree, into a toolchain or dangling ones pass', async () => {
  const l = await homeLayout('denials-guard-links');
  const at = (...parts: string[]): string => join(l.own, ...parts);
  await mkdir(at('src', 'deep', 'er'), { recursive: true });
  await writeFile(at('src', 'a.ts'), 'a');
  // Links that keep a search where it may go: within the worktree, into a kept toolchain, dangling.
  await symlink(at('src', 'a.ts'), at('src', 'alias.ts'));
  await symlink(join(l.home, '.npm'), at('src', 'npm-cache'));
  await symlink(join(l.root, 'nowhere'), at('src', 'dangling'));
  // The session's own temporary folder, kept: sandboxed commands write there.
  const sessionTmp = join(l.tmp, 'sf-claude-links');
  await mkdir(sessionTmp, { mode: 0o700 });
  const denials = await pathDenials({ ...homeScope(l), sessionTmp });
  const ask = (tool: string, input: unknown): Promise<string | undefined> => guard(denials, l.own, tool, input);
  for (const [tool, input] of [['Glob', { pattern: 'src/**' }], ['Glob', { pattern: '**/*.ts' }], ['Grep', { pattern: 'x' }], ['Grep', { pattern: 'x', path: 'src' }]] as const) {
    assert.equal(await ask(tool, input), undefined, `${tool} ${JSON.stringify(input)}`);
  }
  // A link to the home directory planted deep below src: every search that walks src is refused, naming the link.
  await symlink(l.home, at('src', 'deep', 'er', 'home'));
  for (const [tool, input] of [['Glob', { pattern: 'src/**' }], ['Glob', { pattern: '**/*.ts' }], ['Grep', { pattern: 'x' }], ['Grep', { pattern: 'x', path: at('src') }], ['Glob', { pattern: '*', path: at('src', 'deep') }]] as const) {
    const reason = await ask(tool, input);
    assert.ok(reason?.startsWith(FILE_GUARD) && reason.includes(at('src', 'deep', 'er', 'home')), `${tool} ${JSON.stringify(input)}: ${reason}`);
  }
  // A pattern without a glob character matches at any depth: the whole folder is walked. A search of
  // a folder beside the link still passes; a Read of a file stays a check of that path only.
  assert.ok((await ask('Glob', { pattern: 'config' }))?.startsWith(FILE_GUARD));
  assert.ok((await ask('Glob', { pattern: 'docs/**' }))?.startsWith(FILE_GUARD));
  await mkdir(at('docs'));
  assert.equal(await ask('Glob', { pattern: '**', path: at('docs') }), undefined);
  assert.equal(await ask('Read', { file_path: at('src', 'a.ts') }), undefined);
  // Through a folder outside the worktree (one sandboxed commands may write, such as the session's
  // temporary folder) that holds a link to a denied home path.
  await rm(at('src', 'deep', 'er', 'home'));
  const hop = join(sessionTmp, 'hop');
  await mkdir(hop, { recursive: true });
  await symlink(join(l.home, '.kube'), join(hop, 'kube'));
  await symlink(hop, at('src', 'hop'));
  const reason = await ask('Glob', { pattern: 'src/**' });
  assert.ok(reason?.startsWith(FILE_GUARD) && reason.includes(join(hop, 'kube')), reason);
  // A loop of folder links ends (each folder walked once).
  await rm(at('src', 'hop'));
  await symlink(at('src'), at('src', 'deep', 'loop'));
  assert.equal(await ask('Glob', { pattern: 'src/**' }), undefined);
  // A search of a folder that holds the home directory, by path, by an absolute pattern or through a
  // link to it, is refused without any link into the home.
  for (const [tool, input] of [['Grep', { pattern: 'secret', path: l.root }], ['Glob', { pattern: '*/.kube/*', path: l.root }], ['Glob', { pattern: `${l.root}/*/.kube/*` }]] as const) {
    const reason = await ask(tool, input);
    assert.ok(reason?.startsWith(FILE_GUARD) && reason.includes(`holding ${l.home}`), `${tool} ${JSON.stringify(input)}: ${reason}`);
  }
  await symlink(l.root, at('src', 'up'));
  assert.match((await ask('Glob', { pattern: 'src/**' }))!, /links to .* holding /);
  await rm(at('src', 'up'));
  // A toolchain is walked too: sandboxed commands may write in one (Claude Code allows ~/.npm/_logs).
  await mkdir(join(l.home, '.npm', '_logs'), { recursive: true });
  await symlink(join(l.home, '.kube'), join(l.home, '.npm', '_logs', 'kube'));
  for (const input of [{ pattern: 'src/**' }, { pattern: '**', path: join(l.home, '.npm') }]) {
    assert.ok((await ask('Glob', input))?.includes(join(l.home, '.npm', '_logs', 'kube')), JSON.stringify(input));
  }
});

test('SF_SANDBOX_ALLOW_READ (SF-123 Fix 4): an entry that is, or holds, the home directory (or a guarded root) is refused, though no credential exists below the home; so is one that only links there', async () => {
  const l = await layout('denials-allow-read-home');
  // A home with no specific denial below it: no credential, no Claude Code folder.
  const home = join(l.root, 'bare-home');
  await mkdir(join(home, '.m2', 'repository'), { recursive: true });
  await mkdir(join(home, 'notes'), { recursive: true });
  await symlink(home, join(home, '.m2', 'home-link'));
  await symlink('/', join(home, 'root-link'));
  const withAllow = (value: string): DenialScope => ({ ...scope(l, 'job'), env: { ...l.env, HOME: home, SF_SANDBOX_ALLOW_READ: value } });
  for (const value of ['.', './', '.m2/..', '.m2/home-link', 'root-link', '.m2/repository,.']) {
    await assert.rejects(pathDenials(withAllow(value)), (error: { code?: string; message?: string }) => error.code === 'invalid_config' && error.message!.includes('SF_SANDBOX_ALLOW_READ'), value);
  }
  // A toolchain below the home still passes, and the home's other entries stay denied.
  const denials = await pathDenials(withAllow('.m2/repository'));
  assert.ok(denials.kept.includes(join(home, '.m2', 'repository')) && !denials.kept.includes(home));
  assert.ok(denials.sandbox.denyRead.includes(join(home, 'notes')));
});

// The bwrap arguments as mounts, in order (SF-125): [option, ...its values].
function mounts(args: string[]): string[][] {
  const arity: Record<string, number> = { '--die-with-parent': 0, '--unshare-pid': 0, '--seccomp': 1, '--tmpfs': 1, '--dev': 1, '--proc': 1, '--ro-bind': 2, '--bind': 2 };
  const result: string[][] = [];
  for (let index = 0; index < args.length; index += 1) {
    const count = arity[args[index]!];
    assert.ok(count !== undefined, `unexpected bwrap argument ${args[index]}`);
    result.push(args.slice(index, index + count + 1));
    index += count;
  }
  return result;
}

const denialsOf = (denyRead: string[]): PathDenials => ({ tools: [], sandbox: { denyRead, denyWrite: [] }, claudeTmp: { denyRead: [], allowRead: [], allowWrite: [] }, kept: [], hooks: undefined });

// Codex as npm installs it (a link in bin/ to the launcher in node_modules), and a standalone one.
async function codexInstall(name: string): Promise<{ root: string; linked: string; modules: string; standalone: string }> {
  const root = await realpath(await mkdir(join(temp, name), { recursive: true }).then(() => join(temp, name)));
  const launcher = join(root, 'lib', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  await mkdir(dirname(launcher), { recursive: true });
  await writeFile(launcher, '');
  await mkdir(join(root, 'bin'), { recursive: true });
  await symlink(launcher, join(root, 'bin', 'codex'));
  await mkdir(join(root, 'standalone'), { recursive: true });
  await writeFile(join(root, 'standalone', 'codex'), '');
  return { root, linked: join(root, 'bin', 'codex'), modules: join(root, 'lib', 'node_modules'), standalone: join(root, 'standalone', 'codex') };
}

const NODE_PREFIX = dirname(dirname(realpathSync(process.execPath)));

test('gateWrapper (SF-125, SF-161): the socket filter on fd 3, the system read-only, then the denials, then the read-only binds, then CODEX_HOME and the iteration directory read-write, last; no --unshare-net', async () => {
  const codex = await codexInstall('wrapper-order');
  const worktree = join(codex.root, 'worktree');
  // Denials outside /tmp (the test's own files are under it): a directory, a file, one gone, one
  // under the temporary folders (the tmpfs hides it already), and an image's denied jobs/.
  const args = gateWrapper(denialsOf(['/etc', '/usr/bin/env', '/nonexistent-sf-125', '/sf-tmp/x', '/tmp/x', '/var/lib']), {
    worktree, codexPath: codex.linked, codexHome: '/h/.codex', iterationDir: '/var/lib/sf/jobs/app/T/iterations/001', images: ['/var/lib/sf/jobs/app/T/attachments/1.png'], tmp: '/sf-tmp',
  });
  assert.deepEqual(mounts(args), [
    ['--die-with-parent'], ['--unshare-pid'], ['--seccomp', '3'], ['--ro-bind', '/', '/'], ['--dev', '/dev'], ['--proc', '/proc'], ['--tmpfs', '/tmp'], ['--tmpfs', '/sf-tmp'],
    // /usr/bin/env is a link on some systems (Ubuntu 25.10's Rust coreutils): the mount is on its real path.
    ['--tmpfs', '/etc'], ['--ro-bind', '/dev/null', realpathSync('/usr/bin/env')], ['--tmpfs', '/var/lib'],
    ['--ro-bind', worktree, worktree], ['--ro-bind', '/var/lib/sf/jobs/app/T/attachments/1.png', '/var/lib/sf/jobs/app/T/attachments/1.png'],
    ['--ro-bind', codex.modules, codex.modules], ['--ro-bind', NODE_PREFIX, NODE_PREFIX],
    ['--bind', '/h/.codex', '/h/.codex'], ['--bind', '/var/lib/sf/jobs/app/T/iterations/001', '/var/lib/sf/jobs/app/T/iterations/001'],
  ]);
  assert.ok(!args.includes('--unshare-net'));
  // The socket filter (src/seccomp.ts), which spawnSeccomped writes to fd 3, once.
  assert.deepEqual(mounts(args).filter((mount) => mount[0] === '--seccomp'), [['--seccomp', '3']]);
  // A tmp under /tmp has no tmpfs of its own; the worktree under it is bound back after /tmp's.
  const under = mounts(gateWrapper(denialsOf([]), { worktree, codexPath: codex.standalone, codexHome: '/h/.codex', iterationDir: '/i', images: [], tmp: join(temp, 'tmp') }));
  assert.deepEqual(under.filter((mount) => mount[0] === '--tmpfs'), [['--tmpfs', '/tmp']]);
  assert.ok(worktree.startsWith('/tmp/') ? under.findIndex((mount) => mount[1] === worktree) > under.findIndex((mount) => mount[1] === '/tmp') : true);
  // Codex without a node_modules above it: its own folder.
  assert.ok(under.some((mount) => mount.join(' ') === `--ro-bind ${join(codex.root, 'standalone')} ${join(codex.root, 'standalone')}`), JSON.stringify(under));
});

test('gateWrapper (SF-125): a denial inside a bound folder stays (the worktree\'s .env), and a bind inside such a denial is bound again (an image under jobs/), the most specific path winning', async () => {
  const codex = await codexInstall('wrapper-fixup');
  const worktree = join(codex.root, 'worktree');
  const jobs = join(codex.root, 'standalone', 'jobs');
  const image = join(jobs, 'app', 'T', 'attachments', '1.png');
  await mkdir(dirname(image), { recursive: true });
  await mkdir(worktree, { recursive: true });
  await writeFile(join(worktree, '.env'), 'SECRET=1\n');
  await writeFile(image, 'png');
  const args = mounts(gateWrapper(denialsOf([join(worktree, '.env'), jobs]), {
    worktree, codexPath: codex.standalone, codexHome: '/h/.codex', iterationDir: '/i', images: [image], tmp: '/tmp',
  }));
  const index = (mount: string): number => args.findIndex((entry) => entry.join(' ') === mount);
  // The worktree, the image, the Codex folder (holding jobs/) bound; then jobs/ and the .env hidden
  // again, and the image bound again after jobs/; the read-write binds last.
  const bound = (path: string): string => `--ro-bind ${path} ${path}`;
  for (const mount of [bound(worktree), bound(image), bound(join(codex.root, 'standalone')), `--tmpfs ${jobs}`, `--ro-bind /dev/null ${join(worktree, '.env')}`]) {
    assert.ok(index(mount) >= 0, `${mount} in ${JSON.stringify(args)}`);
  }
  assert.ok(index(`--tmpfs ${jobs}`) > index(bound(join(codex.root, 'standalone'))));
  assert.ok(index(`--ro-bind /dev/null ${join(worktree, '.env')}`) > index(bound(worktree)));
  const lastImage = args.map((entry) => entry.join(' ')).lastIndexOf(bound(image));
  assert.ok(lastImage > index(`--tmpfs ${jobs}`), JSON.stringify(args));
  assert.deepEqual(args.slice(-2), [['--bind', '/h/.codex', '/h/.codex'], ['--bind', '/i', '/i']]);
});

test('gateWrapper (SF-133): a denial reached through a link is hidden at its real path, once, since bwrap cannot mount through a link (/var/run/dbus with /var/run a link to /run)', async (t) => {
  const linked = (await lstat('/var/run').catch(() => undefined))?.isSymbolicLink() === true && existsSync('/var/run/dbus');
  if (!linked) {
    t.skip('no /var/run link to a folder holding dbus here');
    return;
  }
  const codex = await codexInstall('wrapper-link');
  const real = realpathSync('/var/run/dbus');
  const args = mounts(gateWrapper(denialsOf(['/var/run/dbus', real]), {
    worktree: join(codex.root, 'worktree'), codexPath: codex.standalone, codexHome: '/h/.codex', iterationDir: '/i', images: [], tmp: '/tmp',
  }));
  assert.deepEqual(args.filter((mount) => mount[1] === real || mount[1] === '/var/run/dbus'), [['--tmpfs', real]]);
});

test('gateWrapperFor (SF-125): the wrapper of pathDenials(scope): every denyRead entry of the job\'s denials outside the temporary folders is hidden', async () => {
  const l = await layout('wrapper-for');
  const codex = await codexInstall('wrapper-for-codex');
  const options = { worktree: l.own, codexPath: codex.linked, codexHome: join(l.home, '.codex'), iterationDir: join(l.state, 'jobs', 'app', 'A-1'), images: [], tmp: l.tmp };
  const args = await gateWrapperFor(scope(l, 'job'), options);
  assert.deepEqual(args, gateWrapper(await pathDenials(scope(l, 'job')), options));
  assert.deepEqual(args.slice(-6), ['--bind', join(l.home, '.codex'), join(l.home, '.codex'), '--bind', join(l.state, 'jobs', 'app', 'A-1'), join(l.state, 'jobs', 'app', 'A-1')]);
});

// SF-336: a factory outside /tmp (the wrappers' private /tmp would hide it all), whose job
// product-frontend/ABC-1 has its worktree (a.txt, a .env) in the state directory's worktree root,
// with the dashboard token and the job's iteration folder in the state directory; the denials built
// for it; then, after them, another workspace's worktree and another ticket's of the own workspace,
// each with a file x.
interface Later {
  root: string;
  home: string;
  state: string;
  own: string;
  later: string[];
  iterationDir: string;
  codexHome: string;
  denials: PathDenials;
}

async function laterLayout(): Promise<Later> {
  const root = await realpath(await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.sf336-')));
  const at = (...parts: string[]): string => join(root, ...parts);
  const worktrees = at('state', 'worktrees');
  const own = join(worktrees, 'product-frontend', 'ABC-1');
  const iterationDir = at('state', 'jobs', 'product-frontend', 'ABC-1', 'iterations', '001');
  for (const dir of [own, iterationDir, at('checkout'), at('config'), at('home', '.claude'), at('codex-home')]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(own, 'a.txt'), 'own\n');
  await writeFile(join(own, '.env'), 'SECRET=1\n');
  await writeFile(at('state', 'dashboard-token'), 'old-token\n');
  await saveRegistry({ workspaces: { 'product-frontend': { read_checkout: at('checkout') } } }, at('config'));
  await prepareClaudeState(at('home', '.claude'), at('home', '.claude.json'));
  const denials = await pathDenials({
    session: 'job', workspace: 'product-frontend', checkout: at('checkout'), worktree: own, stateDir: at('state'), worktreeRoot: worktrees, configDir: at('config'),
    env: { HOME: at('home'), SF_CONFIG_DIR: at('config'), SF_ENV_FILE: at('none.env') }, systemRoot: at('sys'),
  });
  const later = [join(worktrees, 'other-ws', 'ABC-2', 'x'), join(worktrees, 'product-frontend', 'ABC-3', 'x')];
  for (const path of later) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'later\n');
  }
  return { root, home: at('home'), state: at('state'), own, later, iterationDir, codexHome: at('codex-home'), denials };
}

// A shell script that prints <name>:ok or <name>:refused for each check, a command that succeeds or fails.
const probes = (checks: Record<string, string>): string =>
  Object.entries(checks).map(([name, command]) => `if ${command} >/dev/null 2>&1; then echo ${name}:ok; else echo ${name}:refused; fi`).join('\n');

// What a session's commands try in the SF-336 layout: the later worktrees' files, the own worktree
// (read, and written when write), its .env and the dashboard token, each by its content.
const laterChecks = (l: Later, write: boolean): Record<string, string> => ({
  otherWorkspace: `grep -q later '${l.later[0]}'`,
  otherTicket: `grep -q later '${l.later[1]}'`,
  ownRead: `grep -q own '${join(l.own, 'a.txt')}'`,
  ...(write ? { ownWrite: `echo x > '${join(l.own, 'written.txt')}'` } : {}),
  env: `grep -q SECRET '${join(l.own, '.env')}'`,
  token: `grep -q token '${join(l.state, 'dashboard-token')}'`,
});

// What laterChecks prints in a sandbox that holds: only the own worktree's file read (and written).
const laterExpected = (write: boolean): string[] => [
  'otherWorkspace:refused', 'otherTicket:refused', 'ownRead:ok', ...(write ? ['ownWrite:ok'] : []), 'env:refused', 'token:refused',
];

// The Implementer's wrapper of the layout (/bin/sh standing for Claude Code), with a session tmp of its
// own, named with this process's pid: a session that starts meanwhile removes the folder of an ended
// one (src/host-tmp.ts's sweepSessionTmps).
async function laterWrapperPaths(l: Pick<Later, 'own' | 'home'>): Promise<WrapperPaths> {
  const sessionTmp = await realpath(await mkdtemp(join(tmpdir(), `sf-claude-${process.pid}-`)));
  const claudeDir = join(l.home, '.claude');
  return { worktree: l.own, sessionTmp, home: l.home, claudeDir, globalConfig: join(l.home, '.claude.json'), skills: [], executable: '/bin/sh' };
}

// Runs a command to its end; its exit code and output.
function ran(child: ReturnType<typeof spawn>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr!.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.once('error', (error) => resolve({ code: null, stdout, stderr: `${stderr}${error.message}` }));
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('SF-336: worktrees made after the denials were built are denied to the Bash sandbox (the state directory whole, only the own worktree read back) and refused to the file tools with the new reason; Read and Edit in the own worktree pass', async () => {
  const l = await laterLayout();
  try {
    const filesystem = withSandboxDenials(sandboxSettings({}), l.denials.sandbox, l.denials.claudeTmp)!.filesystem!;
    for (const path of l.later) {
      assert.ok(filesystem.denyRead!.some((denied) => within(path, denied)), `${path} readable: ${filesystem.denyRead!.join(' ')}`);
      assert.ok(!filesystem.allowRead!.some((allowed) => within(path, allowed)), `${path} read back: ${filesystem.allowRead!.join(' ')}`);
      assert.ok(!filesystem.allowWrite!.some((allowed) => within(path, allowed)), `${path} written: ${filesystem.allowWrite!.join(' ')}`);
    }
    assert.ok(filesystem.allowRead!.includes(l.own) && filesystem.allowWrite!.includes(l.own));
    assert.ok(filesystem.denyRead!.includes(join(l.own, '.env')));
    const ask = (tool: string, input: unknown): Promise<string | undefined> => guard(l.denials, l.own, tool, input);
    assert.equal(await ask('Read', { file_path: l.later[0] }), `${FILE_GUARD} refuses this Read: ${l.later[0]} is ${STATE_REFUSAL}.`);
    assert.equal(await ask('Read', { file_path: l.later[1] }), `${FILE_GUARD} refuses this Read: ${l.later[1]} is ${STATE_REFUSAL}.`);
    assert.ok((await ask('Grep', { pattern: 'later', path: dirname(l.later[1]!) }))?.includes(STATE_REFUSAL));
    assert.ok((await ask('Glob', { pattern: '*/x', path: dirname(l.own) }))?.includes(STATE_REFUSAL));
    assert.equal(await ask('Read', { file_path: join(l.own, 'a.txt') }), undefined);
    assert.equal(await ask('Edit', { file_path: join(l.own, 'a.txt'), old_string: 'own', new_string: 'own' }), undefined);
    assert.equal(await ask('Grep', { pattern: 'own', path: l.own }), undefined);
  } finally {
    await rm(l.root, { recursive: true, force: true });
  }
});

test('SF-336: under the real bwrap, the Implementer\'s wrapper, the gate\'s and a test run hide the worktrees made after the denials were built, the own worktree\'s .env and the state files; the own worktree stays readable (and writable but in the gate)', { skip: REAL_BWRAP !== undefined && bubblewrapStarts() ? false : BWRAP_CANNOT_START }, async () => {
  const l = await laterLayout();
  const paths = await laterWrapperPaths(l);
  try {
    const implementer = await ran(spawn(REAL_BWRAP!, [...implementerWrapper(l.denials.sandbox, paths), '--chdir', l.own, '--', '/bin/sh', '-c', probes(laterChecks(l, true))], { stdio: ['ignore', 'pipe', 'pipe'] }));
    assert.equal(implementer.code, 0, implementer.stderr);
    assert.deepEqual(implementer.stdout.trim().split('\n'), laterExpected(true), 'the Implementer');
    const wrapper = gateWrapper(l.denials, { worktree: l.own, codexPath: process.execPath, codexHome: l.codexHome, iterationDir: l.iterationDir, images: [], tmp: tmpdir() });
    const gate = await ran(spawnSeccomped(REAL_BWRAP!, wrapper, ['/bin/sh', '-c', probes(laterChecks(l, false))], { env: gateEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] }));
    assert.equal(gate.code, 0, gate.stderr);
    assert.deepEqual(gate.stdout.trim().split('\n'), laterExpected(false), 'the gate');
    const result = await runTestCommand({
      command: probes(laterChecks(l, true)), cwd: l.own, hidden: l.denials.sandbox.denyRead, timeoutMs: 60_000, signal: new AbortController().signal,
      env: { PATH: [dirname(REAL_BWRAP!), '/usr/bin', '/bin'].join(delimiter), HOME: l.home },
    });
    const record = (result as { record: TestsRecord }).record;
    assert.equal(record.outcome, 'passed', record.output);
    assert.deepEqual(record.output.trim().split('\n'), laterExpected(true), 'the test run');
  } finally {
    await rm(paths.sessionTmp, { recursive: true, force: true });
    await rm(l.root, { recursive: true, force: true });
  }
});

test('SF-336: a state file the host renames over while the Implementer\'s wrapper runs stays unreadable inside it', { skip: REAL_BWRAP !== undefined && bubblewrapStarts() ? false : BWRAP_CANNOT_START }, async () => {
  const l = await laterLayout();
  const paths = await laterWrapperPaths(l);
  const token = join(l.state, 'dashboard-token');
  const [ready, go] = [join(l.own, 'ready'), join(l.own, 'go')];
  try {
    // Inside: says it runs, waits for the host's rename, then reads the token.
    const script = `: > '${ready}'; i=0; while [ ! -e '${go}' ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done; if grep -q new-token '${token}' 2>/dev/null; then echo token:ok; else echo token:refused; fi`;
    const child = spawn(REAL_BWRAP!, [...implementerWrapper(l.denials.sandbox, paths), '--chdir', l.own, '--', '/bin/sh', '-c', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    const done = ran(child);
    for (const deadline = Date.now() + 20_000; !existsSync(ready); await new Promise((resolve) => setTimeout(resolve, 50))) {
      assert.ok(Date.now() < deadline && child.exitCode === null, `the wrapped command did not start: ${child.exitCode}`);
    }
    // The host replaces the token by rename, as a rotation does.
    await writeFile(`${token}.new`, 'new-token\n');
    await rename(`${token}.new`, token);
    await writeFile(go, '');
    const outcome = await done;
    assert.equal(outcome.code, 0, outcome.stderr);
    assert.equal(outcome.stdout.trim(), 'token:refused');
  } finally {
    await rm(paths.sessionTmp, { recursive: true, force: true });
    await rm(l.root, { recursive: true, force: true });
  }
});

// SF-336: a state directory inside the own worktree (the worktree root elsewhere), outside /tmp, with
// the dashboard token, the MCP token, an sf.sock stand-in and the job's iteration folder; the
// denials built for it.
interface Nested {
  root: string;
  home: string;
  own: string;
  state: string;
  iterationDir: string;
  codexHome: string;
  denials: PathDenials;
}

const NESTED_STATE_FILES = ['dashboard-token', 'mcp-token', 'sf.sock'];

async function nestedLayout(): Promise<Nested> {
  const root = await realpath(await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.sf336-nested-')));
  const at = (...parts: string[]): string => join(root, ...parts);
  const worktrees = at('worktrees');
  const own = join(worktrees, 'product-frontend', 'ABC-1');
  const state = join(own, '.sf-state');
  const iterationDir = join(state, 'jobs', 'product-frontend', 'ABC-1', 'iterations', '001');
  for (const dir of [own, iterationDir, at('checkout'), at('config'), at('home', '.claude'), at('codex-home')]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(own, 'a.txt'), 'own\n');
  for (const name of NESTED_STATE_FILES) {
    await writeFile(join(state, name), 'token\n');
  }
  await saveRegistry({ workspaces: { 'product-frontend': { read_checkout: at('checkout') } } }, at('config'));
  await prepareClaudeState(at('home', '.claude'), at('home', '.claude.json'));
  const denials = await pathDenials({
    session: 'job', workspace: 'product-frontend', checkout: at('checkout'), worktree: own, stateDir: state, worktreeRoot: worktrees, configDir: at('config'),
    env: { HOME: at('home'), SF_CONFIG_DIR: at('config'), SF_ENV_FILE: at('none.env') }, systemRoot: at('sys'),
  });
  return { root, home: at('home'), own, state, iterationDir, codexHome: at('codex-home'), denials };
}

// What a session's commands try in the nested layout: the own worktree read (and written when
// write), each state file by its content; and what a sandbox that holds prints for them.
const nestedChecks = (l: Nested, write: boolean): Record<string, string> => ({
  ownRead: `grep -q own '${join(l.own, 'a.txt')}'`,
  ...(write ? { ownWrite: `echo x > '${join(l.own, 'written.txt')}'` } : {}),
  ...Object.fromEntries(NESTED_STATE_FILES.map((name) => [name.replace(/[^a-z]/g, ''), `grep -q token '${join(l.state, name)}'`])),
});
const nestedExpected = (write: boolean): string[] => ['ownRead:ok', ...(write ? ['ownWrite:ok'] : []), 'dashboardtoken:refused', 'mcptoken:refused', 'sfsock:refused'];

test('SF-336: a state directory inside the own worktree is denied to the Bash sandbox inside the worktree read back, and hidden after the worktree\'s bind in the Implementer\'s wrapper, the gate\'s and a test run', async () => {
  const l = await nestedLayout();
  const paths = await laterWrapperPaths(l);
  try {
    // The Bash sandbox: the worktree root (which holds the worktree) denied and the worktree read
    // back; the state directory inside it denied for reading and writing, more specific than the
    // carve-back, as the worktree's .env files are.
    const filesystem = withSandboxDenials(sandboxSettings({}), l.denials.sandbox, l.denials.claudeTmp)!.filesystem!;
    assert.ok(filesystem.denyRead!.includes(dirname(dirname(l.own))) && filesystem.allowRead!.includes(l.own), filesystem.denyRead!.join(' '));
    assert.ok(filesystem.denyRead!.includes(l.state) && filesystem.denyWrite!.includes(l.state), filesystem.denyRead!.join(' '));
    assert.ok(!filesystem.allowRead!.some((path) => path !== l.own && within(l.state, path) && within(path, l.own)), filesystem.allowRead!.join(' '));
    // The file tools: each state file refused, the rest of the worktree read.
    for (const name of NESTED_STATE_FILES) {
      const path = join(l.state, name);
      assert.equal(await guard(l.denials, l.own, 'Read', { file_path: path }), `${FILE_GUARD} refuses this Read: ${path} is ${STATE_REFUSAL}.`);
    }
    assert.equal(await guard(l.denials, l.own, 'Read', { file_path: join(l.own, 'a.txt') }), undefined);
    // The mounts: the state directory's empty tmpfs after the worktree's bind (the later mount wins).
    const after = (args: string[], bind: string): void => {
      const line = args.join(' ');
      assert.ok(line.indexOf(bind) >= 0 && line.lastIndexOf(`--tmpfs ${l.state} `) > line.indexOf(bind), line);
    };
    after(implementerWrapper(l.denials.sandbox, paths), `--bind ${l.own} ${l.own}`);
    const gate = gateWrapper(l.denials, { worktree: l.own, codexPath: process.execPath, codexHome: l.codexHome, iterationDir: l.iterationDir, images: [], tmp: tmpdir() });
    after(gate, `--ro-bind ${l.own} ${l.own}`);
    // The gate's iteration folder, inside the state directory, bound read-write after it.
    assert.ok(gate.join(' ').endsWith(`--bind ${l.iterationDir} ${l.iterationDir}`), gate.join(' '));
    after(bwrapArgs({ command: 'true', cwd: l.own, hidden: await hiddenMounts(l.denials.sandbox.denyRead, l.own) }), `--bind ${l.own} ${l.own}`);
  } finally {
    await rm(paths.sessionTmp, { recursive: true, force: true });
    await rm(l.root, { recursive: true, force: true });
  }
});

test('SF-336: under the real bwrap, a state directory inside the own worktree stays unreadable in the Implementer\'s wrapper, the gate\'s and a test run; the rest of the worktree is read (and written but in the gate)', { skip: REAL_BWRAP !== undefined && bubblewrapStarts() ? false : BWRAP_CANNOT_START }, async () => {
  const l = await nestedLayout();
  const paths = await laterWrapperPaths(l);
  try {
    const implementer = await ran(spawn(REAL_BWRAP!, [...implementerWrapper(l.denials.sandbox, paths), '--chdir', l.own, '--', '/bin/sh', '-c', probes(nestedChecks(l, true))], { stdio: ['ignore', 'pipe', 'pipe'] }));
    assert.equal(implementer.code, 0, implementer.stderr);
    assert.deepEqual(implementer.stdout.trim().split('\n'), nestedExpected(true), 'the Implementer');
    const wrapper = gateWrapper(l.denials, { worktree: l.own, codexPath: process.execPath, codexHome: l.codexHome, iterationDir: l.iterationDir, images: [], tmp: tmpdir() });
    const gate = await ran(spawnSeccomped(REAL_BWRAP!, wrapper, ['/bin/sh', '-c', probes(nestedChecks(l, false))], { env: gateEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] }));
    assert.equal(gate.code, 0, gate.stderr);
    assert.deepEqual(gate.stdout.trim().split('\n'), nestedExpected(false), 'the gate');
    const result = await runTestCommand({
      command: probes(nestedChecks(l, true)), cwd: l.own, hidden: l.denials.sandbox.denyRead, timeoutMs: 60_000, signal: new AbortController().signal,
      env: { PATH: [dirname(REAL_BWRAP!), '/usr/bin', '/bin'].join(delimiter), HOME: l.home },
    });
    const record = (result as { record: TestsRecord }).record;
    assert.equal(record.outcome, 'passed', record.output);
    assert.deepEqual(record.output.trim().split('\n'), nestedExpected(true), 'the test run');
  } finally {
    await rm(paths.sessionTmp, { recursive: true, force: true });
    await rm(l.root, { recursive: true, force: true });
  }
});

test('the default tunnel profile folder stays denied when TUNNEL_CLIENT_PROFILE_DIR names another one, under HOME and under XDG_CONFIG_HOME', async () => {
  const l = await layout('denials-tunnel-default');
  await prepareTaskChecksDir(taskChecksDir(l.tmp));
  const xdg = join(l.root, 'xdg');
  for (const [folder, extra] of [[join(l.home, '.config', 'tunnel-client'), {}], [join(xdg, 'tunnel-client'), { XDG_CONFIG_HOME: xdg }]] as const) {
    await mkdir(folder, { recursive: true });
    for (const session of ['job', 'task_check'] as const) {
      const denials = await pathDenials({ ...scope(l, session), env: { ...l.env, ...extra } });
      await assertDenied(l, denials, [l.tunnel, folder], session === 'job' ? l.own : undefined);
    }
  }
});

test('the smoke\'s agents: with the environment childEnv makes, the user\'s real tunnel profiles, one outside HOME and the default one, are denied to the tools and Bash and hidden by the Implementer\'s wrapper and the gate\'s, under the real bwrap too', async (t) => {
  // Outside /tmp: the wrappers' private /tmp would hide it all.
  const root = await realpath(await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.smoke-tunnel-')));
  const at = (...parts: string[]): string => join(root, ...parts);
  const smoke = smokePaths(at('smoke'));
  const own = join(smoke.worktrees, 'smoke', 'SMOKE-1');
  const iterationDir = join(smoke.state, 'jobs', 'smoke', 'SMOKE-1', 'iterations', '001');
  const folders = [at('elsewhere', 'tunnel'), at('home', '.config', 'tunnel-client')];
  const profiles = folders.map((folder) => join(folder, 'software-factory.yaml'));
  let sessionTmp: string | undefined;
  try {
    for (const dir of [own, iterationDir, smoke.work, smoke.config, at('home', '.claude'), at('codex-home'), ...folders]) {
      await mkdir(dir, { recursive: true });
    }
    await writeFile(join(own, 'a.txt'), 'own\n');
    for (const profile of profiles) {
      await writeFile(profile, 'url: http://127.0.0.1:1/mcp/synthetic-token\n');
    }
    await saveRegistry({ workspaces: { smoke: { read_checkout: smoke.work } } }, smoke.config);
    await prepareClaudeState(at('home', '.claude'), at('home', '.claude.json'));
    const env = childEnv({ HOME: at('home'), SF_TUNNEL: 'auto', TUNNEL_CLIENT_PROFILE_DIR: folders[0] }, smoke);
    const denials = await pathDenials({
      session: 'job', workspace: 'smoke', checkout: smoke.work, worktree: own, stateDir: smoke.state, worktreeRoot: smoke.worktrees, env, systemRoot: at('sys'),
    });
    const paths = await laterWrapperPaths({ own, home: at('home') });
    sessionTmp = paths.sessionTmp;
    const implementer = implementerWrapper(denials.sandbox, paths);
    const gate = gateWrapper(denials, { worktree: own, codexPath: process.execPath, codexHome: at('codex-home'), iterationDir, images: [], tmp: tmpdir() });
    for (const folder of folders) {
      for (const tool of ['Read', 'Edit', 'Write']) {
        assert.ok(denials.tools.includes(`${tool}(${absoluteRule(folder)}/**)`), `${tool} ${folder}`);
      }
      assert.ok(denials.sandbox.denyRead.includes(folder) && denials.sandbox.denyWrite.includes(folder), folder);
      for (const wrapper of [implementer, gate]) {
        assert.ok(wrapper.join(' ').includes(`--tmpfs ${folder} `), wrapper.join(' '));
      }
    }
    if (REAL_BWRAP === undefined || !bubblewrapStarts()) {
      t.diagnostic(`not run under the real bwrap: ${BWRAP_CANNOT_START}`);
      return;
    }
    const checks = probes({ ownRead: `grep -q own '${join(own, 'a.txt')}'`, elsewhere: `grep -q synthetic '${profiles[0]}'`, standard: `grep -q synthetic '${profiles[1]}'` });
    const expected = ['ownRead:ok', 'elsewhere:refused', 'standard:refused'];
    const claude = await ran(spawn(REAL_BWRAP, [...implementer, '--chdir', own, '--', '/bin/sh', '-c', checks], { stdio: ['ignore', 'pipe', 'pipe'] }));
    assert.deepEqual([claude.code, claude.stdout.trim().split('\n')], [0, expected], `the Implementer: ${claude.stderr}`);
    const codex = await ran(spawnSeccomped(REAL_BWRAP, gate, ['/bin/sh', '-c', checks], { env: gateEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] }));
    assert.deepEqual([codex.code, codex.stdout.trim().split('\n')], [0, expected], `the gate: ${codex.stderr}`);
  } finally {
    if (sessionTmp !== undefined) {
      await rm(sessionTmp, { recursive: true, force: true });
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('SF-336 Fix 5: an external worktree root missing when a Task check starts is made (0700) and denied whole, so its first worktree, made later, stays denied to the tools and Bash; so is a missing state directory', async () => {
  const l = await layout('denials-root-missing');
  await prepareTaskChecksDir(taskChecksDir(l.tmp));
  const worktrees = join(l.root, 'ext', 'worktrees');
  const state = join(l.root, 'fresh-state');
  const check = await pathDenials({ ...scope(l, 'task_check'), stateDir: state, worktreeRoot: worktrees });
  for (const folder of [worktrees, state]) {
    const info = await lstat(folder);
    assert.ok(info.isDirectory() && (info.mode & 0o777) === 0o700, `${folder}: ${info.mode.toString(8)}`);
  }
  await assertDenied(l, check, [...readWrite(l), state, worktrees], undefined);
  // The root's first worktree, made after the denials: under the tools' Read rule and Bash's denyRead, nothing reads it back.
  const later = join(worktrees, 'app', 'A-1', 'x');
  await mkdir(dirname(later), { recursive: true });
  await writeFile(later, 'later\n');
  assert.ok(check.tools.includes(`Read(${absoluteRule(worktrees)}/**)`), check.tools.join(', '));
  const filesystem = withSandboxDenials(sandboxSettings({}), check.sandbox, check.claudeTmp)!.filesystem!;
  assert.ok(filesystem.denyRead!.some((path) => within(later, path)) && filesystem.denyWrite!.some((path) => within(later, path)), filesystem.denyRead!.join(' '));
  assert.ok(!(filesystem.allowRead ?? []).some((path) => within(later, path)), (filesystem.allowRead ?? []).join(' '));
});

test('SF-336 Fix 5: a worktree root that cannot be made (a dangling link, a file in its path) stops the session with denied_folder_missing, naming it', async () => {
  const l = await layout('denials-root-unmakeable');
  const dangling = join(l.root, 'dangling-root');
  await symlink(join(l.root, 'nowhere'), dangling);
  await writeFile(join(l.root, 'a-file'), 'x\n');
  for (const root of [dangling, join(l.root, 'a-file', 'worktrees')]) {
    for (const session of ['task_check', 'job'] as const) {
      await assert.rejects(pathDenials({ ...scope(l, session), worktreeRoot: root }), (error: unknown) => {
        assert.ok(error instanceof FactoryError && error.code === DENIED_FOLDER_MISSING && error.message.includes(root), String(error));
        return true;
      });
    }
  }
  assert.ok(!existsSync(join(l.root, 'nowhere')));
});

test('SF-336 Fix 5: under the real bwrap, the Codex gate of a Task check started before its external worktree root existed hides the root\'s first worktree, made later; the check\'s checkout stays readable', { skip: REAL_BWRAP !== undefined && bubblewrapStarts() ? false : BWRAP_CANNOT_START }, async () => {
  // Outside /tmp: the wrapper's private /tmp would hide it all.
  const root = await realpath(await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.sf336-missing-')));
  const at = (...parts: string[]): string => join(root, ...parts);
  const checkout = at('checks', 'check-1', 'repo');
  const iterationDir = at('checks', 'check-1', 'codex');
  const worktrees = at('ext', 'worktrees');
  try {
    for (const dir of [checkout, iterationDir, at('checkout'), at('config'), at('home'), at('codex-home'), at('state')]) {
      await mkdir(dir, { recursive: true });
    }
    await writeFile(join(checkout, 'a.txt'), 'own\n');
    await saveRegistry({ workspaces: { app: { read_checkout: at('checkout') } } }, at('config'));
    // The Codex check's denials (task-check-codex.ts): a job session whose worktree is the check's checkout.
    const denials = await pathDenials({
      session: 'job', workspace: 'app', checkout: at('checkout'), worktree: checkout, stateDir: at('state'), worktreeRoot: worktrees, configDir: at('config'),
      env: { HOME: at('home'), SF_CONFIG_DIR: at('config'), SF_ENV_FILE: at('none.env') }, systemRoot: at('sys'),
    });
    const later = join(worktrees, 'app', 'A-1', 'x');
    await mkdir(dirname(later), { recursive: true });
    await writeFile(later, 'later\n');
    const wrapper = gateWrapper(denials, { worktree: checkout, codexPath: process.execPath, codexHome: at('codex-home'), iterationDir, images: [], tmp: tmpdir() });
    const checks = { ownRead: `grep -q own '${join(checkout, 'a.txt')}'`, later: `grep -q later '${later}'` };
    const gate = await ran(spawnSeccomped(REAL_BWRAP!, wrapper, ['/bin/sh', '-c', probes(checks)], { env: gateEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] }));
    assert.equal(gate.code, 0, gate.stderr);
    assert.deepEqual(gate.stdout.trim().split('\n'), ['ownRead:ok', 'later:refused']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
