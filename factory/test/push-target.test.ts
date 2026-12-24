// Where a push of origin goes (src/push-target.ts), on real repositories: the push addresses that are
// origin's own project or a folder on this machine, the foreign ones with their reason, no password in
// any reason, and pushBranch, which refuses a foreign one before any Git LFS step.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, before, test } from 'node:test';
import { pushBranch } from '../src/mr.js';
import { foreignPushTarget } from '../src/push-target.js';

const HTTPS = 'https://github.com/acme/app.git';
const UNREADABLE = 'an address the factory cannot read';
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const reason = (push: string, fetch: string): string =>
  `origin's push address is ${push}, but its fetch address is ${fetch}. Make both the same project in your checkout, then push again; or push it yourself.`;

let dir: string;
const home = process.env.HOME;
before(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'sf-push-target-')));
  // The ~/.gitconfig of the user (its insteadOf rewrites) stays out of these repositories.
  process.env.HOME = dir;
});
after(async () => {
  process.env.HOME = home;
  await rm(dir, { recursive: true, force: true });
});

// A new repository whose origin is fetched from fetch and has these push addresses of its own.
let count = 0;
function checkout(fetch: string, ...push: string[]): string {
  const repo = join(dir, `repo-${(count += 1)}`);
  git(dir, 'init', '-q', '-b', 'main', repo);
  git(repo, 'remote', 'add', 'origin', fetch);
  for (const address of push) {
    git(repo, 'config', '--add', 'remote.origin.pushurl', address);
  }
  return repo;
}

test('allowed: no push address of its own, the same project over HTTPS or SSH whatever its .git, letter case and port, and a folder on this machine', async () => {
  const cases: Array<[string, string[]]> = [
    [HTTPS, []],
    ['/srv/repos/app.git', []],
    // Not read by parseOrigin, but the same text.
    ['../app.git', []],
    ['../app.git', ['../app.git']],
    [HTTPS, ['git@github.com:acme/app.git']],
    ['git@github.com:acme/app.git', [HTTPS]],
    [HTTPS, ['https://github.com/acme/app']],
    [HTTPS, ['git@GitHub.com:Acme/App.git']],
    [HTTPS, ['ssh://git@github.com:22/acme/app.git']],
    [HTTPS, ['ssh://me%40corp.example@github.com/acme/app.git']],
    // An escape in the user part that leaves the host where it is: "git", and a password with a #, a ?, a % and a space.
    [HTTPS, ['ssh://%67it@github.com/acme/app.git']],
    ['ssh://%67it@github.com/acme/app.git', [HTTPS]],
    [HTTPS, ['ssh://git%3Aa%23b%3Fc%25d%20e@github.com/acme/app.git']],
    ['ssh://git@[::1]/acme/app.git', ['ssh://%67it@[::1]:2222/acme/app.git']],
    ['https://git.corp:8443/group/sub/app.git', ['ssh://git@git.corp:2222/group/sub/app.git']],
    [HTTPS, ['https://user:hunter2@github.com/acme/app.git']],
    [HTTPS, ['/srv/mirrors/app.git']],
    [HTTPS, ['file:///srv/mirrors/app.git']],
    [HTTPS, ['git@github.com:acme/app.git', '/srv/mirrors/app.git', HTTPS]],
  ];
  for (const [fetch, push] of cases) {
    assert.equal(await foreignPushTarget(checkout(fetch, ...push)), undefined, `${fetch} <- ${push.join(', ')}`);
  }
});

test('refused: another project, another host, an address that cannot be read; the reason names the first foreign address by host and path', async () => {
  const cases: Array<[string, string[], string]> = [
    [HTTPS, ['https://github.com/acme/other.git'], reason('github.com/acme/other', 'github.com/acme/app')],
    [HTTPS, ['git@github.com:someone/app.git'], reason('github.com/someone/app', 'github.com/acme/app')],
    [HTTPS, ['git@gitlab.com:acme/app.git'], reason('gitlab.com/acme/app', 'github.com/acme/app')],
    ['https://git.corp:8443/group/app.git', ['https://git.other:8443/group/app.git'], reason('git.other:8443/group/app', 'git.corp:8443/group/app')],
    [HTTPS, ['git@github.com:acme/app.git', 'git@github.com:someone/app.git', 'git@gitlab.com:acme/app.git'], reason('github.com/someone/app', 'github.com/acme/app')],
    // An alias of the SSH configuration: the factory cannot tell where it leads.
    [HTTPS, ['work:acme/app.git'], reason('work/acme/app', 'github.com/acme/app')],
    [HTTPS, ['../app.git'], reason(UNREADABLE, 'github.com/acme/app')],
    [HTTPS, ['svn://github.com/acme/app'], reason(UNREADABLE, 'github.com/acme/app')],
    ['/srv/repos/app.git', ['git@github.com:acme/app.git'], reason('github.com/acme/app', UNREADABLE)],
    // Two addresses that cannot be read are not the same project.
    ['../app.git', ['../other.git'], reason(UNREADABLE, UNREADABLE)],
  ];
  for (const [fetch, push, expected] of cases) {
    assert.equal(await foreignPushTarget(checkout(fetch, ...push)), expected, `${fetch} <- ${push.join(', ')}`);
  }
});

test('refused: a second address of origin without push addresses, which Git pushes to as well', async () => {
  const repo = checkout(HTTPS);
  git(repo, 'config', '--add', 'remote.origin.url', 'https://github.com/someone/app.git');
  assert.equal(await foreignPushTarget(repo), reason('github.com/someone/app', 'github.com/acme/app'));
});

test('the user\'s rewrites count: a pushInsteadOf to another host is refused, one to SSH of the same project and an insteadOf for both are not', async () => {
  const elsewhere = checkout(HTTPS);
  git(elsewhere, 'config', 'url.git@gitlab.com:.pushInsteadOf', 'https://github.com/');
  assert.equal(await foreignPushTarget(elsewhere), reason('gitlab.com/acme/app', 'github.com/acme/app'));
  const ssh = checkout(HTTPS);
  git(ssh, 'config', 'url.git@github.com:.pushInsteadOf', 'https://github.com/');
  assert.equal(await foreignPushTarget(ssh), undefined);
  const both = checkout('gh:acme/app.git', 'gh:acme/app.git');
  git(both, 'config', 'url.https://github.com/.insteadOf', 'gh:');
  assert.equal(await foreignPushTarget(both), undefined);
});

test('refused: no remote origin, in Git\'s words', async () => {
  const repo = join(dir, 'no-remote');
  git(dir, 'init', '-q', '-b', 'main', repo);
  assert.equal(await foreignPushTarget(repo), "git remote failed: error: No such remote 'origin'");
});

test('refused: a list of addresses that is cut off, whatever Git\'s exit code, without any of its text', async () => {
  // Folders up to the limit of 1 MiB, then a foreign address: Git has written it all when it is stopped.
  const folders = Array.from({ length: 256 }, (_, index) => `/hunter2/${index}/`.padEnd(4095, 'x'));
  const pushes = checkout(HTTPS);
  const pushurls = [...folders, 'https://gitlab.com/acme/app.git'].map((address) => `\tpushurl = ${address}\n`).join('');
  await writeFile(join(pushes, '.git', 'config'), `[remote "origin"]\n\turl = ${HTTPS}\n${pushurls}`);
  const cut = "git remote gave 1 MiB or more for origin's addresses, too much to check them all";
  assert.equal(await foreignPushTarget(pushes), cut);
  const fetches = checkout(HTTPS);
  await writeFile(join(fetches, '.git', 'config'), `[remote "origin"]\n\turl = https://user:hunter2@github.com/acme/${'x'.repeat(1024 * 1024)}\n`);
  assert.equal(await foreignPushTarget(fetches), cut);
});

test('no password of an address is in a reason, nor does an address that Git reads as another host or path pass as the project', async () => {
  const cases: Array<[string, string, string]> = [
    ['https://user:hunter2@github.com/acme/app.git', 'https://user:hunter2@gitlab.com/acme/app.git', reason('gitlab.com/acme/app', 'github.com/acme/app')],
    [HTTPS, 'ssh://git:hunter2@gitlab.com/acme/app.git', reason('gitlab.com/acme/app', 'github.com/acme/app')],
    [HTTPS, 'https://gitlab.com/acme/app.git?private_token=hunter2', reason('gitlab.com/acme/app', 'github.com/acme/app')],
    // A slash or an @ in the password, and a remote helper's address: more than a host and a path.
    [HTTPS, 'https://user:x/hunter2@gitlab.com/acme/app.git', reason(UNREADABLE, 'github.com/acme/app')],
    [HTTPS, 'https://user:1/hunter2@gitlab.com/acme/app.git', reason(UNREADABLE, 'github.com/acme/app')],
    [HTTPS, 'user:x/hunter2@gitlab.com:acme/app.git', reason(UNREADABLE, 'github.com/acme/app')],
    [HTTPS, 'user:p@hunter2@gitlab.com:acme/app.git', reason(UNREADABLE, 'github.com/acme/app')],
    [HTTPS, 'https::https://user:hunter2@gitlab.com/acme/app.git', reason(UNREADABLE, 'github.com/acme/app')],
    [HTTPS, 'https::https://gitlab.com/acme/app.git?private_token=hunter2', reason(UNREADABLE, 'github.com/acme/app')],
    // Git takes everything before the first colon as the SSH host: this one leads to git.evil.
    [HTTPS, 'git.evil:x@github.com:acme/app.git', reason(UNREADABLE, 'github.com/acme/app')],
    // Git decodes an ssh:// address before it looks for the host, and takes a host in brackets first: git.evil again.
    [HTTPS, 'ssh://git.evil%2F@github.com/acme/app.git', reason(UNREADABLE, 'github.com/acme/app')],
    [HTTPS, 'ssh://git.evil%2f@github.com/acme/app.git', reason(UNREADABLE, 'github.com/acme/app')],
    [HTTPS, 'ssh://a@[git.evil]:x@github.com/acme/app.git', reason(UNREADABLE, 'github.com/acme/app')],
    [HTTPS, 'ssh://a%40%5Bgit.evil%5D@github.com/acme/app.git', reason(UNREADABLE, 'github.com/acme/app')],
    // Also when the brackets stand in the path, or behind a character that a URL parser drops.
    [HTTPS, 'ssh://git@github.com/x%40[git.evil]/../acme/app.git', reason(UNREADABLE, 'github.com/acme/app')],
    [HTTPS, 'ssh://git@github.com/x%40%5bgit.evil%5d/../acme/app.git', reason(UNREADABLE, 'github.com/acme/app')],
    [HTTPS, 'ssh://git@github.com/x\r%40[git.evil]/../acme/app.git', reason(UNREADABLE, 'github.com/acme/app')],
    // An escaped slash makes another path of it: someone/acme/app. So does a .. segment that the server resolves.
    [HTTPS, 'ssh://git@github.com/someone%2Fapp/../acme/app.git', reason(UNREADABLE, 'github.com/acme/app')],
    ['https://git.corp/group/sub/app.git', 'ssh://git@git.corp/group/sub//../app.git', reason(UNREADABLE, 'git.corp/group/sub/app')],
    ['https://git.corp/group/sub/app.git', 'ssh://git@git.corp/group/sub//%2e./app.git', reason(UNREADABLE, 'git.corp/group/sub/app')],
    // An escaped @, or a second one, leaves the user part in the host; an SSH path keeps a query.
    [HTTPS, 'ssh://user%3Ahunter2%40gitlab.com/acme/app.git', reason(UNREADABLE, 'github.com/acme/app')],
    [HTTPS, 'hunter2@corp@gitlab.com:acme/app.git', reason(UNREADABLE, 'github.com/acme/app')],
    [HTTPS, 'git@gitlab.com:acme/app.git?private_token=hunter2', reason(UNREADABLE, 'github.com/acme/app')],
    // A ? is part of an SSH path.
    [HTTPS, 'ssh://git@github.com/acme/app?/../../someone/app', reason(UNREADABLE, 'github.com/acme/app')],
  ];
  for (const [fetch, push, expected] of cases) {
    const found = await foreignPushTarget(checkout(fetch, push));
    assert.equal(found, expected, push);
    assert.doesNotMatch(found!, /hunter2/, push);
  }
});

test('Git\'s own error about a setting is left out when it may hold a password, however long that is, and shown when it holds no address', async () => {
  const broken = async (setting: string): Promise<string | undefined> => {
    const repo = checkout(HTTPS);
    await writeFile(join(repo, '.git', 'config'), `[remote "origin"]\n\turl = ${HTTPS}\n${setting}\n`);
    return foreignPushTarget(repo);
  };
  const settings = [
    '[url "https://user:hunter2@gitlab.com/"]\n\tinsteadOf',
    // Its @ stands behind the 500 characters that gitFailure shows, or behind the point where Git itself cuts its message off.
    `[url "https://user:${'hunter2'.repeat(100)}@gitlab.com/"]\n\tinsteadOf`,
    `[url "https://user:${'hunter2'.repeat(1000)}@gitlab.com/"]\n\tinsteadOf`,
    `[url "user:${'hunter2'.repeat(1000)}@gitlab.com:"]\n\tinsteadOf`,
    // A space or a line break in the password, and an address without a scheme.
    '[url "https://user:hunter2 hunter2@gitlab.com/"]\n\tpushInsteadOf',
    '\tfetch = "https://user:a\\nhunter2@gitlab.com/a:b:c"',
    '[url "user:hunter2@gitlab.com:"]\n\tinsteadOf',
    // Not only url settings.
    '[remote "user:hunter2@gitlab.com:acme/app.git"]\n\turl',
  ];
  for (const setting of settings) {
    assert.equal(await broken(setting), 'git remote failed, and its error may hold a password; run "git remote get-url origin" in your checkout to read it', setting.slice(0, 80));
  }
  assert.equal(await broken('[remote "origin"]\n\tproxy'),
    "git remote failed: error: missing value for 'remote.origin.proxy'\nfatal: bad config variable 'remote.origin.proxy' in file '.git/config' at line 4");
});

test('pushBranch refuses a foreign push address before any Git LFS step, whatever the job changed, and sends nothing', async (t) => {
  // A fake git-lfs on PATH that logs its calls.
  const bin = join(dir, 'bin');
  const log = join(dir, 'lfs.log');
  await mkdir(bin);
  await writeFile(join(bin, 'git-lfs'), `#!/bin/sh\necho "$*" >> '${log}'\n`);
  await chmod(join(bin, 'git-lfs'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path ?? ''}`;
  t.after(() => {
    process.env.PATH = path;
  });
  const bare = join(dir, 'origin.git');
  git(dir, 'init', '-q', '--bare', '-b', 'main', bare);
  const repo = checkout(bare);
  const commit = (message: string): string => git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message);
  await writeFile(join(repo, '.gitattributes'), '*.bin filter=lfs\n');
  git(repo, 'add', '--all');
  commit('base');
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'switch', '-q', '-c', 'T-1-lfs');
  // The LFS step would refuse this one itself: the job changed .lfsconfig.
  await writeFile(join(repo, '.lfsconfig'), '[lfs]\n\turl = https://elsewhere.invalid/lfs\n');
  await writeFile(join(repo, 'a.bin'), 'a\n');
  git(repo, 'add', '--all');
  commit('binary');
  const lfsCalls = (): Promise<string> => readFile(log, 'utf8').catch(() => '');
  await rm(log, { force: true });

  git(repo, 'remote', 'set-url', 'origin', HTTPS);
  git(repo, 'remote', 'set-url', '--push', 'origin', 'https://user:hunter2@gitlab.invalid/acme/app.git');
  assert.deepEqual(await pushBranch(repo, 'T-1-lfs', 'main'), {
    code: 'mr_push_failed', message: `refusing to push T-1-lfs: ${reason('gitlab.invalid/acme/app', 'github.com/acme/app')}`,
  });
  assert.equal(await lfsCalls(), '');
  // The protection of main comes first.
  assert.equal((await pushBranch(repo, 'main', 'main'))?.code, 'mr_push_protected');

  // The address repaired: the LFS step runs again, with its own refusal.
  git(repo, 'remote', 'set-url', '--push', 'origin', bare);
  assert.equal((await pushBranch(repo, 'T-1-lfs', 'main'))?.message, 'refusing to push T-1-lfs: the job changed .lfsconfig; push it yourself after checking it');
  assert.equal(await lfsCalls(), 'version\n');
  assert.equal(git(bare, 'for-each-ref', 'refs/heads/T-1-lfs'), '');
});
