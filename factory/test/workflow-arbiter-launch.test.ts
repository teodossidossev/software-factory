// The workflow arbiter's isolated session (src/execution/workflow-agent-launch.ts): the mounts
// validated and laid out (runtime and scratch visible, the credentials bound read-only, the homes,
// the worktree and the state folder hidden), the environment's allowlist, the acknowledgement as the
// first stderr line of the current attempt only, the refusals before any launch at no cost, the Codex
// probe, and on a capable Linux (nested bubblewrap allowed) a real launch of a fixture Codex.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FactoryError } from '../src/errors.js';
import {
  ACK_PREFIX, Acknowledgement, ARBITER_VENDOR_UNAVAILABLE, codexHasFlags, credentialFiles, nodeScript, packageFolders, prepareWorkflowAgentLaunch, runArbiterSession, SANDBOX_UNAVAILABLE, type SessionInput,
  GLOBAL_MODULES, SYSTEM_PATHS, SYSTEM_TOP,
} from '../src/execution/workflow-agent-launch.js';
import { gateConfig } from '../src/config.js';
import { findBwrap } from '../src/gate.js';
import { spawnSeccomped } from '../src/seccomp.js';
import { FAKE } from './support/harness.js';

const root = await mkdtemp(join(tmpdir(), 'sf-arbiter-launch-'));
after(() => rm(root, { recursive: true, force: true }));

let made = 0;
// A host of its own: a home with the providers' folders, a worktree and a state folder.
async function host(): Promise<{ home: string; worktree: string; state: string; tmp: string }> {
  made += 1;
  const base = join(root, `host ${made}`);
  const home = join(base, 'home');
  await mkdir(join(home, '.claude'), { recursive: true });
  await mkdir(join(home, '.codex'), { recursive: true });
  await mkdir(join(base, 'worktree'), { recursive: true });
  await mkdir(join(base, 'state'), { recursive: true });
  await mkdir(join(base, 'tmp'), { recursive: true });
  return { home, worktree: join(base, 'worktree'), state: join(base, 'state'), tmp: join(base, 'tmp') };
}

const unavailable = (error: unknown): boolean => error instanceof FactoryError && error.code === SANDBOX_UNAVAILABLE;

test('the launch keeps an allowlist of the environment, the scratch folders private, the credentials read-only in the scratch, and the homes, worktree and state hidden', async () => {
  const site = await host();
  await writeFile(join(site.home, '.codex', 'auth.json'), '{"token":"t"}');
  await writeFile(join(site.home, '.claude', '.credentials.json'), '{"token":"c"}');
  const env = {
    HOME: site.home, PATH: '/usr/bin', LANG: 'C.UTF-8', LC_ALL: 'C', TZ: 'UTC', https_proxy: 'http://proxy:8080', NO_PROXY: 'localhost',
    CODEX_API_KEY: 'codex-key', OPENAI_API_KEY: 'openai-key', ANTHROPIC_API_KEY: 'anthropic-key', CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
    SF_DASHBOARD_TOKEN: 'factory', GITHUB_TOKEN: 'gh', SSH_AUTH_SOCK: '/run/agent', AWS_SECRET_ACCESS_KEY: 'aws', USER: 'me',
  };
  const codex = await prepareWorkflowAgentLaunch({ vendor: 'codex', env, hide: [site.worktree, site.state], tmpRoot: site.tmp });
  try {
    assert.deepEqual(Object.keys(codex.env).sort(), ['CODEX_API_KEY', 'CODEX_HOME', 'HOME', 'LANG', 'LC_ALL', 'NO_PROXY', 'OPENAI_API_KEY', 'PATH', 'TMPDIR', 'TZ', 'https_proxy']);
    assert.equal(codex.env.CODEX_HOME, join(codex.scratch, 'config'));
    assert.equal(codex.env.HOME, join(codex.scratch, 'home'));
    for (const part of await readdir(codex.scratch)) {
      assert.equal((await lstat(join(codex.scratch, part))).mode & 0o777, 0o700, part);
    }
    assert.equal((await lstat(codex.scratch)).mode & 0o777, 0o700);
    // The runtime: an executable installed in a node_modules under the home, with a platform
    // companion beside its package, another package beside it, and a registered checkout that lies
    // inside the package's folder (hidden again there).
    const tools = join(site.home, 'tools', 'node_modules');
    const companion = `codex-${process.platform}-${process.arch}`;
    for (const dir of ['codex', companion, 'other', join('codex', 'checkout')]) {
      await mkdir(join(tools, dir), { recursive: true });
    }
    await writeFile(join(tools, 'codex', 'codex.js'), '');
    const elsewhere = join(site.home, 'elsewhere-checkout');
    const inside = await prepareWorkflowAgentLaunch({ vendor: 'codex', env, hide: [site.state, join(tools, 'codex', 'checkout'), elsewhere], tmpRoot: site.tmp });
    const wrapper = inside.wrapper(join(tools, 'codex', 'codex.js'));
    await inside.dispose();
    const pairs = (flag: string): string[][] => wrapper.flatMap((arg, index) => (arg === flag ? [[wrapper[index + 1]!, wrapper[index + 2]!]] : []));
    // The seccomp program is read from fd 3; the host is not bound whole, only the system's paths
    // (each when present), the runtime, its named companions, the scratch and the credential.
    assert.deepEqual(wrapper.slice(0, 6), ['--die-with-parent', '--unshare-pid', '--unshare-ipc', '--new-session', '--seccomp', '3']);
    const companions = [`${join(tools, companion)}`, `${join(tools, companion)}-gnu`, `${join(tools, companion)}-musl`];
    assert.deepEqual(pairs('--ro-bind-try').map(([source]) => source), [...SYSTEM_PATHS, ...companions]);
    // /usr never whole, nor /usr/local, /usr/src, /usr/share or an unlisted /usr/share folder.
    const sources = [...pairs('--ro-bind-try'), ...pairs('--ro-bind'), ...pairs('--bind')].map(([source]) => source!);
    for (const absent of ['/', '/usr', '/usr/local', '/usr/src', '/usr/share', '/usr/share/doc', '/usr/lib/node_modules']) {
      assert.ok(!sources.includes(absent), absent);
    }
    assert.deepEqual(sources.filter((source) => source.startsWith('/usr/share/')), ['/usr/share/ca-certificates', '/usr/share/zoneinfo']);
    // The top-level folders: a link into /usr made again as that link, a real folder bound.
    for (const top of SYSTEM_TOP) {
      const stat = lstatSync(top, { throwIfNoEntry: false });
      const made = wrapper.flatMap((arg, index) => ((arg === '--symlink' || arg === '--ro-bind') && wrapper[index + 2] === top ? [[arg, wrapper[index + 1]!]] : []));
      assert.deepEqual(made, stat === undefined ? [] : stat.isSymbolicLink() ? [['--symlink', readlinkSync(top)]] : [['--ro-bind', top]], top);
    }
    // The runtime is the executable, its package and node's executable alone (not node's prefix).
    assert.deepEqual(pairs('--ro-bind').map(([source]) => source).filter((source) => !SYSTEM_TOP.includes(source!)), [join(tools, 'codex', 'codex.js'), join(tools, 'codex'), realpathSync(process.execPath), join(site.home, '.codex', 'auth.json')]);
    // The global node packages hidden (when this host has them) before the runtime is bound; a checkout inside the runtime hidden again.
    const tmpfs = wrapper.flatMap((arg, index) => (arg === '--tmpfs' ? [wrapper[index + 1]!] : []));
    assert.deepEqual(tmpfs, [...GLOBAL_MODULES.filter((path) => existsSync(path)), '/tmp', join(tools, 'codex', 'checkout')]);
    // A runtime installed among the global packages is bound back by its own package folder.
    assert.deepEqual(packageFolders('/usr/lib/node_modules/@openai/codex/bin/codex.js').root, ['/usr/lib/node_modules/@openai/codex']);
    // No mount shows the home, the state, the worktree, the other package or a checkout elsewhere.
    const shown = [...pairs('--ro-bind-try'), ...pairs('--ro-bind'), ...pairs('--bind')].map(([, target]) => target!);
    for (const hidden of [site.home, site.state, site.worktree, join(tools, 'other'), elsewhere]) {
      assert.ok(!shown.some((target) => target === hidden || hidden.startsWith(`${target}/`)), hidden);
    }
    assert.deepEqual(packageFolders('/usr/local/bin/codex'), { root: [], companions: [] });
    // The credential bound read-only into the scratch's configuration folder, which is writable.
    assert.deepEqual(pairs('--ro-bind').filter(([source]) => source!.endsWith('auth.json')), [[join(site.home, '.codex', 'auth.json'), join(inside.scratch, 'config', 'auth.json')]]);
    assert.deepEqual(pairs('--bind'), [[inside.scratch, inside.scratch]]);
    assert.deepEqual(wrapper.slice(-2), ['--chdir', join(inside.scratch, 'work')]);
    // The hiding comes after the runtime, the scratch after it, the credential after the scratch.
    assert.ok(wrapper.lastIndexOf('--tmpfs') < wrapper.indexOf('--bind') && wrapper.indexOf('--bind') < wrapper.lastIndexOf('--ro-bind'));
    assert.deepEqual(codex.command('/opt/codex', ['exec', '-']).slice(0, 2), ['/bin/sh', '-c']);
    assert.deepEqual(codex.command('/opt/codex', ['exec', '-']).slice(3), [codex.nonce, '/opt/codex', 'exec', '-']);
    assert.throws(() => codex.wrapper(join(site.home, 'missing-codex')), unavailable);
  } finally {
    await codex.dispose();
  }
  await assert.rejects(lstat(codex.scratch));
  const claude = await prepareWorkflowAgentLaunch({ vendor: 'claude', env, hide: [], tmpRoot: site.tmp });
  try {
    assert.deepEqual(Object.keys(claude.env).sort(), ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_TMPDIR', 'CLAUDE_CONFIG_DIR', 'HOME', 'LANG', 'LC_ALL', 'NO_PROXY', 'PATH', 'TMPDIR', 'TZ', 'https_proxy']);
    const wrapper = claude.wrapper(process.execPath);
    assert.ok(wrapper.join(' ').includes(`--ro-bind ${join(site.home, '.claude', '.credentials.json')} ${join(claude.scratch, 'config', '.credentials.json')}`));
  } finally {
    await claude.dispose();
  }
  // CLAUDE_CONFIG_DIR and CODEX_HOME of the host are read before the scratch overrides them.
  const other = join(site.home, 'elsewhere');
  await mkdir(other);
  await writeFile(join(other, 'auth.json'), '{}');
  const moved = await prepareWorkflowAgentLaunch({ vendor: 'codex', env: { ...env, CODEX_HOME: other }, hide: [], tmpRoot: site.tmp });
  try {
    assert.ok(moved.wrapper(process.execPath).includes(join(other, 'auth.json')));
    assert.equal(moved.env.CODEX_HOME, join(moved.scratch, 'config'));
  } finally {
    await moved.dispose();
  }
});

test('a credential reached through a link, linked twice, or not a regular file refuses the launch; a missing one is not bound', async () => {
  const site = await host();
  assert.deepEqual(await credentialFiles('codex', join(site.home, '.codex')), []);
  await writeFile(join(site.home, 'real.json'), '{}');
  await symlink(join(site.home, 'real.json'), join(site.home, '.codex', 'auth.json'));
  await assert.rejects(credentialFiles('codex', join(site.home, '.codex')), unavailable);
  await rm(join(site.home, '.codex', 'auth.json'));
  await link(join(site.home, 'real.json'), join(site.home, '.codex', 'auth.json'));
  await assert.rejects(credentialFiles('codex', join(site.home, '.codex')), unavailable);
  await rm(join(site.home, '.codex', 'auth.json'));
  await mkdir(join(site.home, '.codex', 'auth.json'));
  await assert.rejects(credentialFiles('codex', join(site.home, '.codex')), unavailable);
  // A folder on the way that is a link.
  await mkdir(join(site.home, 'codex-real'));
  await writeFile(join(site.home, 'codex-real', 'auth.json'), '{}');
  await symlink(join(site.home, 'codex-real'), join(site.home, 'codex-link'));
  await assert.rejects(credentialFiles('codex', join(site.home, 'codex-link')), unavailable);
  assert.deepEqual(await credentialFiles('codex', join(site.home, 'codex-real')), [join(site.home, 'codex-real', 'auth.json')]);
  await assert.rejects(prepareWorkflowAgentLaunch({ vendor: 'codex', env: { HOME: site.home, CODEX_HOME: join(site.home, 'codex-link') }, hide: [], tmpRoot: site.tmp }), unavailable);
  // Nothing was left in the scratch root by the refusal.
  assert.deepEqual(await readdir(site.tmp), []);
});

test('a provider given through a link starts from the paths the wrapper binds: a package script as node\'s real executable and the script\'s real path, a native one by its real path, for both providers', async () => {
  const site = await host();
  const bin = join(site.tmp, 'bin');
  await mkdir(bin);
  const scripts = {
    codex: join(site.home, 'tools', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
    claude: join(site.home, 'tools', 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'),
  };
  for (const [vendor, script] of Object.entries(scripts) as Array<['codex' | 'claude', string]>) {
    await mkdir(join(script, '..'), { recursive: true });
    await writeFile(script, '#!/usr/bin/env node\n');
    await symlink(script, join(bin, vendor));
    const prepared = await prepareWorkflowAgentLaunch({ vendor, env: { HOME: site.home, PATH: '/usr/bin' }, hide: [], tmpRoot: site.tmp });
    try {
      const wrapper = prepared.wrapper(join(bin, vendor));
      const bound = wrapper.flatMap((arg, index) => (arg === '--ro-bind' ? [wrapper[index + 1]!] : []));
      const command = prepared.command(join(bin, vendor), ['--version']);
      // node's real executable, then the script's real path: both bound; the link is never run.
      assert.deepEqual(command.slice(3), [prepared.nonce, realpathSync(process.execPath), realpathSync(script), '--version'], vendor);
      assert.ok(bound.includes(realpathSync(process.execPath)) && bound.includes(realpathSync(script)), vendor);
      assert.ok(!command.includes(join(bin, vendor)) && !bound.includes(join(bin, vendor)), vendor);
    } finally {
      await prepared.dispose();
    }
  }
  // A native executable behind a link: its real path alone, which the wrapper binds.
  const native = join(site.home, 'native-codex');
  await writeFile(native, '#!/bin/sh\necho codex 1.0\n');
  await chmod(native, 0o755);
  await symlink(native, join(bin, 'native'));
  const prepared = await prepareWorkflowAgentLaunch({ vendor: 'codex', env: { HOME: site.home }, hide: [], tmpRoot: site.tmp });
  assert.deepEqual(prepared.command(join(bin, 'native'), ['--version']).slice(4), [realpathSync(native), '--version']);
  assert.ok(prepared.wrapper(join(bin, 'native')).includes(realpathSync(native)));
  await prepared.dispose();
  // What counts as a node script: a .js, .mjs or .cjs file, or a shebang naming node.
  assert.deepEqual([nodeScript('/x/a.js'), nodeScript('/x/a.mjs'), nodeScript('/x/a.cjs'), nodeScript(native), nodeScript(join(site.home, 'missing'))], [true, true, true, false, false]);
  const bare = join(site.home, 'bare-node');
  await writeFile(bare, '#!/usr/bin/env node\nconsole.log(1);\n');
  assert.equal(nodeScript(bare), true);
});

test('the acknowledgement is the first stderr line, the nonce\'s, for a current attempt; anything else refuses at once', () => {
  const refused: string[] = [];
  const ok = new Acknowledgement('n1', () => true, () => refused.push('ok'));
  ok.chunk(`${ACK_PREFIX} n`);
  assert.equal(ok.state, 'waiting');
  ok.chunk('1\nlater output\n');
  assert.equal(ok.state, 'ok');
  ok.chunk('more');
  assert.equal(ok.state, 'ok');
  for (const [first, current] of [[`${ACK_PREFIX} n2\n`, true], ['bwrap: warning\n', true], [`${ACK_PREFIX} n1\n`, false], [`${'x'.repeat(200)}`, true]] as const) {
    const ack = new Acknowledgement('n1', () => current, () => refused.push(first));
    ack.chunk(first);
    assert.equal(ack.state, 'refused', first.slice(0, 30));
  }
  assert.equal(refused.length, 4);
});

const input = (site: Awaited<ReturnType<typeof host>>, extra: Partial<SessionInput> = {}): SessionInput => ({
  vendor: 'codex', executable: undefined, bwrapPath: '/usr/bin/bwrap', model: undefined, effort: undefined, env: { HOME: site.home, PATH: process.env.PATH ?? '/usr/bin' },
  hide: [site.worktree, site.state], tmpRoot: site.tmp, signal: new AbortController().signal, current: () => true, ...extra,
});

// A fixture Codex: --help lists the flags given; exec reads its prompt, writes the reply to
// --output-last-message, reports a turn's usage and, as its reason, the first of the worktree's and
// home's markers and the probed paths it can see ("hidden" when it sees none).
async function fakeCodex(dir: string, flags: string, worktree: string, home: string, probes: readonly string[] = []): Promise<string> {
  const path = join(dir, 'codex');
  const tests = [join(worktree, 'marker'), join(home, '.codex', 'marker'), ...probes].map((probe) => `if [ "$seen" = hidden ] && [ -e '${probe}' ]; then seen='${probe}'; fi`);
  await writeFile(path, [
    '#!/bin/sh',
    `if [ "$2" = "--help" ]; then echo "usage ${flags}"; exit 0; fi`,
    'out=""; prev=""',
    'for arg in "$@"; do if [ "$prev" = "--output-last-message" ]; then out="$arg"; fi; prev="$arg"; done',
    'cat > /dev/null',
    'seen="hidden"',
    ...tests,
    'printf \'{"decision":"decline","action":null,"payload":null,"reason":"%s","assessments":[]}\' "$seen" > "$out"',
    'echo \'{"type":"turn.completed","usage":{"input_tokens":30,"cached_input_tokens":10,"output_tokens":12}}\'',
  ].join('\n'));
  await chmod(path, 0o755);
  return path;
}

test('refused before any launch at no cost: no bwrap, not Linux, a Codex without the isolating flags; the probe reads exec --help', async () => {
  const site = await host();
  assert.deepEqual(await runArbiterSession('p', input(site, { bwrapPath: undefined })).then((outcome) => [outcome.ok, !outcome.ok && outcome.code, outcome.usage]), [false, SANDBOX_UNAVAILABLE, { codex_tokens: 0 }]);
  assert.deepEqual(await runArbiterSession('p', input(site, { platform: 'darwin' })).then((outcome) => [outcome.ok, !outcome.ok && outcome.code]), [false, SANDBOX_UNAVAILABLE]);
  const bare = await fakeCodex(site.tmp, '--skip-git-repo-check', site.worktree, site.home);
  assert.equal(await codexHasFlags(bare, {}), false);
  assert.deepEqual(await runArbiterSession('p', input(site, { executable: bare })).then((outcome) => [outcome.ok, !outcome.ok && outcome.code, outcome.usage]), [false, ARBITER_VENDOR_UNAVAILABLE, { codex_tokens: 0 }]);
  assert.deepEqual(await runArbiterSession('p', input(site, { executable: undefined })).then((outcome) => !outcome.ok && outcome.code), ARBITER_VENDOR_UNAVAILABLE);
  const full = join(site.tmp, 'full');
  await mkdir(full);
  assert.equal(await codexHasFlags(await fakeCodex(full, '--skip-git-repo-check --ignore-user-config --ignore-rules', site.worktree, site.home), {}), true);
  assert.equal(await codexHasFlags(join(site.tmp, 'missing'), {}), false);
  // Every refusal left no scratch folder behind.
  assert.deepEqual((await readdir(site.tmp)).filter((name) => name.startsWith('sf-arbiter-')), []);
});

test('an attempt cancelled before its provider starts launches nothing, makes no scratch folder and costs nothing', async () => {
  const site = await host();
  const codex = await fakeCodex(site.tmp, '--skip-git-repo-check --ignore-user-config --ignore-rules', site.worktree, site.home);
  const cancelled = new AbortController();
  cancelled.abort();
  for (const vendor of ['codex', 'claude'] as const) {
    const outcome = await runArbiterSession('p', input(site, { vendor, executable: vendor === 'codex' ? codex : FAKE, signal: cancelled.signal }));
    assert.deepEqual([outcome.ok, !outcome.ok && outcome.code, outcome.usage], [false, 'cancelled', vendor === 'codex' ? { codex_tokens: 0 } : { claude_usd: 0 }], vendor);
  }
  assert.deepEqual((await readdir(site.tmp)).filter((name) => name.startsWith('sf-arbiter-')), []);
});

// A fake bwrap for the Claude path: it logs the environment it gets (names, and the values of the
// overrides), runs the command after "--" from --chdir's folder, with HOME put back to the fake
// Claude Code's home (its scripts live there), as the real wrapper would show the scratch.
async function fakeBwrap(dir: string, fakeHome: string, log: string): Promise<string> {
  const path = join(dir, 'bwrap');
  await writeFile(path, [
    '#!/bin/sh',
    'dir=""',
    'while [ "$#" -gt 0 ]; do if [ "$1" = "--" ]; then shift; break; fi; if [ "$1" = "--chdir" ]; then dir="$2"; fi; shift; done',
    `env | sort > '${log}'`,
    `printf '%s\\n' "$@" > '${log}.argv'`,
    'if [ -n "$dir" ]; then cd "$dir"; fi',
    `HOME='${fakeHome}' exec "$@"`,
  ].join('\n'));
  await chmod(path, 0o755);
  return path;
}

test('the Claude path: the guarded spawn starts the CLI in the wrapper with only the allowlisted and the SDK\'s own variables, after the acknowledgement; the reply is validated and its usage is the result\'s USD', async () => {
  const site = await host();
  const fakeHome = join(site.tmp, 'fake-home');
  await mkdir(fakeHome);
  const reply = { decision: 'decline', action: null, payload: null, reason: 'A human decides this.', assessments: [] };
  await writeFile(join(fakeHome, 'fake-review.json'), JSON.stringify({ reviews: [{ output: reply, costTotal: 0.0321 }] }));
  const log = join(site.tmp, 'bwrap-env.log');
  const bwrap = await fakeBwrap(site.tmp, fakeHome, log);
  const env = { HOME: site.home, PATH: process.env.PATH ?? '/usr/bin', ANTHROPIC_API_KEY: 'anthropic-key', SF_DASHBOARD_TOKEN: 'factory', GITHUB_TOKEN: 'gh', CODEX_API_KEY: 'codex-key', SSH_AUTH_SOCK: '/run/agent' };
  // The CLI given through a link in a bin folder: started by its real path, through node's real executable.
  const bin = join(site.tmp, 'bin');
  await mkdir(bin);
  await symlink(FAKE, join(bin, 'claude.js'));
  const outcome = await runArbiterSession('Decide.', input(site, { vendor: 'claude', executable: join(bin, 'claude.js'), bwrapPath: bwrap, env, platform: 'linux' }));
  assert.ok(outcome.ok, !outcome.ok ? `${outcome.code}: ${outcome.message}` : '');
  assert.deepEqual([outcome.reply, outcome.usage], [reply, { claude_usd: 0.0321 }]);
  const argv = (await readFile(`${log}.argv`, 'utf8')).split('\n');
  assert.deepEqual([argv[0], argv[1], argv[4], argv[5]], ['/bin/sh', '-c', realpathSync(process.execPath), realpathSync(FAKE)]);
  assert.ok(!argv.includes(join(bin, 'claude.js')));
  const seen = Object.fromEntries((await readFile(log, 'utf8')).trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  for (const name of ['SF_DASHBOARD_TOKEN', 'GITHUB_TOKEN', 'CODEX_API_KEY', 'SSH_AUTH_SOCK']) {
    assert.equal(name in seen, false, name);
  }
  assert.equal(seen.ANTHROPIC_API_KEY, 'anthropic-key');
  assert.match(seen.HOME!, /sf-arbiter-[^/]+\/home$/);
  assert.match(seen.CLAUDE_CONFIG_DIR!, /sf-arbiter-[^/]+\/config$/);
  assert.equal(seen.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
  // A wrapper whose first stderr line is not the acknowledgement: the reply is refused.
  const noisy = join(site.tmp, 'noisy');
  await mkdir(noisy);
  const loud = join(noisy, 'bwrap');
  await writeFile(loud, `#!/bin/sh\necho "bwrap: a warning" >&2\nexec '${bwrap}' "$@"\n`);
  await chmod(loud, 0o755);
  await writeFile(join(fakeHome, 'fake-review.json'), JSON.stringify({ reviews: [{ output: reply }] }));
  await rm(join(fakeHome, 'fake-review.count'), { force: true });
  const refused = await runArbiterSession('Decide.', input(site, { vendor: 'claude', executable: FAKE, bwrapPath: loud, env, platform: 'linux' }));
  assert.deepEqual([refused.ok, !refused.ok && refused.code], [false, SANDBOX_UNAVAILABLE]);
});

// Whether this host lets the tests nest bubblewrap (a sandboxed test run may not).
const nests = (): boolean => {
  const bwrap = findBwrap();
  return bwrap !== undefined && process.platform === 'linux' && spawnSync(bwrap, ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', 'true']).status === 0;
};

test('on a capable Linux: a fixture Codex runs in the wrapper, acknowledged, sees neither the worktree, the home, an unlisted /usr/share folder nor a checkout planted outside the registered paths, and its usage is the turn\'s input plus output', { skip: nests() ? false : 'bubblewrap cannot nest here' }, async () => {
  const site = await host();
  await writeFile(join(site.worktree, 'marker'), 'x');
  await writeFile(join(site.home, '.codex', 'marker'), 'x');
  // A checkout with an AGENTS.md in a temporary folder of the host, registered nowhere and hidden by no listed path.
  const planted = await mkdtemp(join(root, 'planted-checkout-'));
  await writeFile(join(planted, 'AGENTS.md'), 'Instructions an arbiter must not read.\n');
  // An unlisted /usr/share folder this host has.
  assert.ok(existsSync('/usr/share/doc'), 'the host has /usr/share/doc');
  const bin = join(root, `bin ${made}`);
  await mkdir(bin);
  const codex = await fakeCodex(bin, '--skip-git-repo-check --ignore-user-config --ignore-rules', site.worktree, site.home, ['/usr/share/doc', join(planted, 'AGENTS.md'), '/usr/local', '/usr/src']);
  const outcome = await runArbiterSession('Decide.', input(site, { executable: codex, bwrapPath: findBwrap() }));
  assert.ok(outcome.ok, !outcome.ok ? outcome.message : '');
  assert.deepEqual([outcome.reply.decision, outcome.reply.reason, outcome.usage], ['decline', 'hidden', { codex_tokens: 42 }]);
  // A session cancelled before it starts never acknowledged: nothing spent.
  const cancelled = new AbortController();
  cancelled.abort();
  const stopped = await runArbiterSession('Decide.', input(site, { executable: codex, bwrapPath: findBwrap(), signal: cancelled.signal }));
  assert.deepEqual([stopped.ok, !stopped.ok && stopped.code, stopped.usage], [false, 'cancelled', { codex_tokens: 0 }]);
});

// The provider executables this host would launch: Claude's CLI (SF_CLAUDE, else the SDK's own
// native CLI of this platform) and Codex (as the gate finds it); each undefined when absent.
function providerExecutables(): Record<'claude' | 'codex', string | undefined> {
  const sdk = join(fileURLToPath(import.meta.resolve('@anthropic-ai/claude-agent-sdk')), '..', '..', `claude-agent-sdk-${process.platform}-${process.arch}`, 'claude');
  const claude = process.env.SF_CLAUDE || sdk;
  const gate = (() => {
    try {
      return gateConfig(process.env);
    } catch { // an invalid gate setting here: no Codex to start
      return undefined;
    }
  })();
  return { claude: existsSync(claude) ? claude : undefined, codex: gate?.on === true ? gate.codexPath : undefined };
}

test('on a capable Linux: each provider executable starts with --version through the launcher\'s wrapper, acknowledged first, with no credentials', { skip: nests() ? false : 'bubblewrap cannot nest here' }, async (t) => {
  const site = await host();
  const bwrap = findBwrap()!;
  // Each provider its own subtest: one not found here shows as skipped, never as passed.
  for (const [vendor, executable] of Object.entries(providerExecutables()) as Array<['claude' | 'codex', string | undefined]>) {
    await t.test(vendor, { skip: executable === undefined ? 'not installed here' : false }, async () => {
      const path = executable!;
      // No login and no key in the environment: --version needs neither.
      const prepared = await prepareWorkflowAgentLaunch({ vendor, env: { HOME: site.home, PATH: process.env.PATH ?? '/usr/bin' }, hide: [site.worktree, site.state], tmpRoot: site.tmp });
      try {
        const ran = await new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
          const child = spawnSeccomped(bwrap, prepared.wrapper(path), prepared.command(path, ['--version']), { cwd: prepared.work, env: prepared.env, stdio: ['ignore', 'pipe', 'pipe'] });
          let stdout = '';
          let stderr = '';
          child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
          child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
          child.once('close', (code) => done({ code, stdout, stderr }));
        });
        assert.equal(ran.code, 0, `${vendor}: ${ran.stderr}`);
        assert.equal(ran.stderr.split('\n')[0], `${ACK_PREFIX} ${prepared.nonce}`, vendor);
        assert.notEqual(ran.stdout.trim(), '', vendor);
      } finally {
        await prepared.dispose();
      }
    });
  }
});
