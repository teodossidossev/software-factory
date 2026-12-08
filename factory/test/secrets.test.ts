// The state directory and the token files: prepareStateDir makes, narrows or refuses the state
// directory at sf serve's start; a token is read without following a link and only from a private
// regular file of this user; factoryTokens still finds a token whose file has wider bits.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { access, chmod, lstat, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { DASHBOARD_TOKEN_FILE, factoryTokens, folderOwners, MCP_TOKEN_FILE, othersMayRename, prepareStateDir, privateGroup, readTokenFile, rootUid, trustedFolder, unmappedUid } from '../src/secrets.js';
import { readToken } from '../src/dashboard.js';
import { ensureMcpToken, readMcpToken } from '../src/server.js';
import { FactoryError } from '../src/errors.js';
import { temp } from './support/harness.js';

const UID = process.getuid!();
const TOKEN = 'c'.repeat(64);
const invalid = (): FactoryError => new FactoryError('invalid_token', 'no token');
const mode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;

async function folder(name: string): Promise<string> {
  const dir = join(temp, name);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  return dir;
}

test('prepareStateDir: a missing state directory is made, its parents too, with mode 0700; the user\'s own 0777 one is narrowed to 0700', async () => {
  const root = await folder('state-made');
  const missing = join(root, 'a', 'b', 'state');
  await prepareStateDir(missing, UID);
  assert.equal(await mode(missing), 0o700);
  // Through a relative link above it (followed, its target's folders checked): made in the target.
  await mkdir(join(root, 'real-parent'));
  await symlink('a/../real-parent', join(root, 'linked-parent'));
  await prepareStateDir(join(root, 'linked-parent', 'state'), UID);
  assert.equal(await mode(join(root, 'real-parent', 'state')), 0o700);

  const wide = join(root, 'wide');
  await mkdir(wide);
  await chmod(wide, 0o777);
  await prepareStateDir(wide, UID);
  assert.equal(await mode(wide), 0o700);
});

test('prepareStateDir: a linked state directory, another owner\'s, and one under another owner\'s folder are refused with state_dir_unsafe, naming the path', async () => {
  const root = await folder('state-refused');
  const real = join(root, 'real');
  await mkdir(real, { mode: 0o700 });
  const linked = join(root, 'linked');
  await symlink(real, linked);
  await assert.rejects(prepareStateDir(linked, UID), (error: FactoryError) => error.code === 'state_dir_unsafe' && error.message.includes(linked) && /a link/.test(error.message));
  // A dangling link too: it is not followed to make its target.
  const dangling = join(root, 'dangling');
  await symlink(join(root, 'nowhere'), dangling);
  await assert.rejects(prepareStateDir(dangling, UID), { code: 'state_dir_unsafe' });
  await assert.rejects(stat(join(root, 'nowhere')), { code: 'ENOENT' });
  // Another owner's (the injected uid is not the directory's owner); its mode is left as it is. The
  // owners are injected so every folder above real passes in a plain shell and in the sandbox alike:
  // this user's folders count as root's, and the factory's user is the owner of / (root in a plain
  // shell), or UID + 1 where / reads as this user's (the sandbox). The home folder and the private
  // group stay this process's, whose write bits the folders above real are checked against.
  await chmod(real, 0o755);
  const top = (await stat('/')).uid;
  const another = top === UID ? UID + 1 : top;
  await assert.rejects(prepareStateDir(real, another, { ...(await folderOwners()), root: UID, unmapped: undefined }), (error: FactoryError) => error.code === 'state_dir_unsafe' && error.message.includes(real) && /another user/.test(error.message));
  assert.equal(await mode(real), 0o755);
  // A trailing slash, which would follow the link, does not get it past: refused, its target left as it is.
  await assert.rejects(prepareStateDir(`${linked}/`, UID), (error: FactoryError) => error.code === 'state_dir_unsafe' && error.message.includes(linked) && /a link/.test(error.message));
  assert.equal(await mode(real), 0o755);
  // Nor a `..` after a link (the kernel takes it from the link's target, resolve from the link): refused before anything is looked up.
  await assert.rejects(prepareStateDir(`${linked}/../real`, UID), (error: FactoryError) => error.code === 'state_dir_unsafe' && /has a \.\. in its path/.test(error.message));
  assert.equal(await mode(real), 0o755);
  // Under a folder of another owner: with no owner counting as root (nor as unmapped), a root's
  // folder above it (/ at the latest) is one, and the message names it.
  const none = { root: undefined, unmapped: undefined };
  await assert.rejects(prepareStateDir(real, UID, none), (error: FactoryError) => error.code === 'state_dir_unsafe' && error.message.includes(real) && /is under \/\S*, which belongs to neither you nor root/.test(error.message));
  assert.equal(await mode(real), 0o755);
  // Control: with this process's owners, the same directory is the user's own and is narrowed.
  await prepareStateDir(real, UID);
  assert.equal(await mode(real), 0o700);
});

test('rootUid: root reads as the inside uid of the range that maps the parent\'s 0, and is unmapped in a rootless or user-only namespace; no uid_map is 0', () => {
  assert.equal(rootUid(undefined), 0);
  assert.equal(rootUid('         0          0 4294967295\n'), 0);
  // The sandbox's nesting: the user's uid maps the parent's 0.
  assert.equal(rootUid('      1000          0          1\n'), 1000);
  // Rootless: the namespace's 0 is an ordinary host user; keep-id: 0 is a sub-uid, the user is 1000.
  assert.equal(rootUid('         0       1000          1\n'), undefined);
  assert.equal(rootUid('         0     100000       1000\n      1000       1000          1\n      1001     101000      64535\n'), undefined);
  assert.equal(rootUid('      1000       1000          1\n'), undefined);
});

test('prepareStateDir: a missing state directory under a folder of another owner is refused before anything is made', async () => {
  const root = await folder('state-missing-refused');
  const missing = join(root, 'a', 'b', 'state');
  // No owner counts as root: a root's folder above root (/ at the latest) is another owner's.
  await assert.rejects(prepareStateDir(missing, UID, { root: undefined, unmapped: undefined }), (error: FactoryError) => error.code === 'state_dir_unsafe' && error.message.includes(missing) && /is under \/\S*, which belongs to neither you nor root/.test(error.message));
  await assert.rejects(stat(join(root, 'a')), { code: 'ENOENT' });
  // Another uid than the folders' owner (/ passing as root's): the first folder from the top that is
  // not root's, one that holds root, is refused by name.
  const top = { root: (await stat('/')).uid, unmapped: undefined };
  await assert.rejects(prepareStateDir(missing, UID + 1, top), (error: FactoryError) => {
    const folder = /is under (\/\S*), which belongs to neither you nor root/.exec(error.message)?.[1];
    return error.code === 'state_dir_unsafe' && folder !== undefined && folder !== '/' && `${root}/`.startsWith(`${folder}/`);
  });
  await assert.rejects(stat(join(root, 'a')), { code: 'ENOENT' });
  // Control: this process's user and owners make it.
  await prepareStateDir(missing, UID);
  assert.equal(await mode(missing), 0o700);
});

test('prepareStateDir: a state directory under another owner\'s folder this user cannot search is refused by that folder\'s name, before anything inside it is looked up', async (t) => {
  // /root: root's, mode 0700 on a usual system; here only / counts as trusted besides the user.
  const slash = await stat('/');
  const home = await stat('/root').catch(() => undefined);
  const searchable = await access('/root', constants.X_OK).then(() => true, () => false);
  if (home === undefined || home.uid !== slash.uid || UID === slash.uid || searchable) {
    t.skip('no /root of /\'s owner that this user cannot search');
    return;
  }
  const owners = { root: undefined, unmapped: slash.uid };
  await assert.rejects(prepareStateDir('/root/sf/state', UID, owners), (error: FactoryError) => error.code === 'state_dir_unsafe' && error.message.includes('is under /root, which belongs to neither you nor root'));
});

test('unmappedUid: the overflow uid counts as unmapped only when the uid_map maps no uid of that number inside', () => {
  // No user namespace: 65534 is mapped (the real nobody).
  assert.equal(unmappedUid('         0          0 4294967295\n', '65534\n'), undefined);
  // A sandbox that maps only the user, nested or not.
  assert.equal(unmappedUid('      1000       1000          1\n', '65534\n'), 65534);
  assert.equal(unmappedUid('      1000          0          1\n', '65534\n'), 65534);
  // Rootless with sub-uids: 65534 is inside a mapped range.
  assert.equal(unmappedUid('         0       1000          1\n         1     100000      65536\n', '65534\n'), undefined);
  assert.equal(unmappedUid(undefined, '65534\n'), undefined);
  assert.equal(unmappedUid('      1000       1000          1\n', undefined), undefined);
  assert.equal(unmappedUid('      1000       1000          1\n', 'x\n'), undefined);
});

test('trustedFolder: the user\'s or root\'s folder passes anywhere; an unmapped owner\'s only for /, never for the home folder or another; anyone else\'s nowhere', () => {
  const owners = { root: 0, unmapped: 65534 };
  assert.ok(trustedFolder('/tmp', 0, 1000, owners));
  assert.ok(trustedFolder('/tmp/x', 1000, 1000, owners));
  assert.ok(!trustedFolder('/tmp/x', 1001, 1000, owners));
  assert.ok(trustedFolder('/', 65534, 1000, owners));
  assert.ok(!trustedFolder('/', 1001, 1000, owners));
  for (const folder of ['/tmp', '/home', '/home/u', '/home/u/sub']) {
    assert.ok(!trustedFolder(folder, 65534, 1000, owners), folder);
  }
  // Root not mapped: a folder that reads as uid 0 is not root's (another account's), so it does not pass.
  assert.ok(!trustedFolder('/tmp', 0, 1000, { ...owners, root: undefined }));
  // No unmapped uid (no user namespace: 65534 is the real nobody): / of that owner does not pass.
  assert.ok(!trustedFolder('/', 65534, 1000, { ...owners, unmapped: undefined }));
});

test('prepareStateDir: a state directory under a folder where another account may rename it (others\' or a shared group\'s write bits, no sticky bit) is refused, made or not, naming that folder; a sticky one, the user\'s private group\'s and the home folder pass', async () => {
  const root = await folder('state-open-parent');
  await chmod(root, 0o755);
  const open = join(root, 'open');
  await mkdir(open);
  await chmod(open, 0o777);
  const owners = { ...(await folderOwners()), home: undefined, group: undefined };
  const refused = (state: string) => (error: FactoryError) => error.code === 'state_dir_unsafe' && error.message.includes(state) && error.message.includes(`is under ${open}, where another account may rename what it holds (mode 777)`);
  // Missing: refused before anything is made; existing, the user's own 0700 one: refused too.
  const missing = join(open, 'a', 'state');
  await assert.rejects(prepareStateDir(missing, UID, owners), refused(missing));
  await assert.rejects(stat(join(open, 'a')), { code: 'ENOENT' });
  const existing = join(open, 'existing');
  await mkdir(existing, { mode: 0o700 });
  await assert.rejects(prepareStateDir(existing, UID, owners), refused(existing));
  // Through a link of the user's own that points into it: the folder of its target is refused.
  await symlink(open, join(root, 'via'));
  await assert.rejects(prepareStateDir(join(root, 'via', 'existing'), UID, owners), (error: FactoryError) => error.code === 'state_dir_unsafe' && error.message.includes(`is under ${open},`));
  // A group's write bits: refused unless that group is the user's private one.
  await chmod(open, 0o770);
  const gid = (await stat(open)).gid;
  await assert.rejects(prepareStateDir(existing, UID, owners), (error: FactoryError) => error.code === 'state_dir_unsafe' && error.message.includes(`is under ${open}, where another account may rename what it holds (mode 770)`));
  await assert.rejects(prepareStateDir(existing, UID, { ...owners, group: gid + 1 }), { code: 'state_dir_unsafe' });
  await prepareStateDir(existing, UID, { ...owners, group: gid });
  // Others' write bits with the sticky bit (as /tmp has): only the entry's owner, the folder's or root may rename it.
  await chmod(open, 0o1777);
  await prepareStateDir(missing, UID, owners);
  assert.equal(await mode(missing), 0o700);
  // The home folder others may write, and a folder above it: not checked (the default state directory).
  await chmod(open, 0o777);
  await prepareStateDir(existing, UID, { ...owners, home: open });
  await prepareStateDir(existing, UID, { ...owners, home: join(open, 'existing', 'home') });
  // A folder inside the home folder is checked: a home of root's, open inside it, is refused.
  await assert.rejects(prepareStateDir(existing, UID, { ...owners, home: root }), refused(existing));
});

test('prepareStateDir: a link on the way to the state directory that belongs to neither the user nor root is refused, naming it', async (t) => {
  // /lib: a link of /'s owner on a merged-/usr system; here only / counts as trusted besides the user.
  const slash = await lstat('/');
  const lib = await lstat('/lib').catch(() => undefined);
  if (lib === undefined || !lib.isSymbolicLink() || lib.uid !== slash.uid || UID === slash.uid) {
    t.skip('no /lib link of /\'s owner');
    return;
  }
  await assert.rejects(prepareStateDir('/lib/sf/state', UID, { root: undefined, unmapped: slash.uid }), (error: FactoryError) => error.code === 'state_dir_unsafe' && error.message.includes('is under the link /lib, which belongs to neither you nor root'));
});

test('othersMayRename: others\' write bits, or a group\'s other than the private one, without the sticky bit; never for /, the home folder or a folder above it', () => {
  const owners = { root: 0, unmapped: undefined, home: '/home/u', group: 1000 };
  assert.ok(othersMayRename('/srv/x', 0o777, 0, owners));
  assert.ok(othersMayRename('/srv/x', 0o757, 1000, owners));
  assert.ok(othersMayRename('/srv/x', 0o775, 100, owners));
  assert.ok(!othersMayRename('/srv/x', 0o775, 1000, owners));
  assert.ok(othersMayRename('/srv/x', 0o775, 1000, { ...owners, group: undefined }));
  assert.ok(!othersMayRename('/srv/x', 0o755, 100, owners));
  assert.ok(!othersMayRename('/tmp', 0o1777, 0, owners));
  for (const folder of ['/', '/home', '/home/u']) {
    assert.ok(!othersMayRename(folder, 0o777, 0, owners), folder);
  }
  // Inside the home folder, or beside it with a common prefix: checked.
  for (const folder of ['/home/u/.local', '/home/us', '/home/u2']) {
    assert.ok(othersMayRename(folder, 0o777, 0, owners), folder);
  }
  // No home folder: / alone is not checked.
  assert.ok(othersMayRename('/home', 0o777, 0, { ...owners, home: undefined }));
  assert.ok(!othersMayRename('/', 0o777, 0, { ...owners, home: undefined }));
});

test('privateGroup: the primary group of the user alone; another account in it, as primary group or member, or a missing entry or file is none', () => {
  const passwd = 'root:x:0:0::/root:/bin/bash\nu:x:1000:1000::/home/u:/bin/bash\nbroken:x:1002::/:/bin/false\n';
  assert.equal(privateGroup(1000, 1000, passwd, 'root:x:0:\nu:x:1000:\n'), 1000);
  // An empty field is no id: broken's empty primary group is not root's 0.
  assert.equal(privateGroup(0, 0, passwd, 'root:x:0:\n'), 0);
  assert.equal(privateGroup(1000, 1000, passwd, 'u:x:1000:u\n'), 1000);
  assert.equal(privateGroup(1000, 1000, passwd, 'u:x:1000:u,v\n'), undefined);
  assert.equal(privateGroup(1000, 1000, `${passwd}v:x:1001:1000::/home/v:/bin/bash\n`, 'u:x:1000:\n'), undefined);
  assert.equal(privateGroup(1000, 1000, passwd, 'root:x:0:\n'), undefined);
  assert.equal(privateGroup(1001, 1000, passwd, 'u:x:1000:\n'), undefined);
  assert.equal(privateGroup(1000, 1000, undefined, 'u:x:1000:\n'), undefined);
  assert.equal(privateGroup(1000, 1000, passwd, undefined), undefined);
  assert.equal(privateGroup(undefined, 1000, passwd, 'u:x:1000:\n'), undefined);
});

test('prepareStateDir: a 0644 dashboard-token of the user\'s own is narrowed to 0600 and keeps its token; a linked one is left and not read as a token', async () => {
  const state = await folder('state-token');
  await writeFile(join(state, DASHBOARD_TOKEN_FILE), `${TOKEN}\n`, { mode: 0o644 });
  await chmod(join(state, DASHBOARD_TOKEN_FILE), 0o644);
  // Before the start, the wider file is not a usable token.
  await assert.rejects(readToken(state), { code: 'invalid_token' });
  await prepareStateDir(state, UID);
  assert.equal(await mode(join(state, DASHBOARD_TOKEN_FILE)), 0o600);
  assert.equal(await readToken(state), TOKEN);

  const linkedState = await folder('state-token-link');
  const outside = join(await folder('state-token-outside'), 'token');
  await writeFile(outside, `${TOKEN}\n`, { mode: 0o600 });
  await symlink(outside, join(linkedState, DASHBOARD_TOKEN_FILE));
  await prepareStateDir(linkedState, UID);
  await assert.rejects(readToken(linkedState), (error: FactoryError) => error.code === 'invalid_token' && !error.message.includes(TOKEN));
  await assert.rejects(readTokenFile(linkedState, DASHBOARD_TOKEN_FILE, invalid), { code: 'invalid_token' });
});

test('prepareStateDir: a folder named dashboard-token is removed with what it holds, not through a link inside it; one it cannot remove is refused, naming it', async () => {
  const state = await folder('state-token-folder');
  const outside = join(await folder('state-token-folder-outside'), 'kept');
  await writeFile(outside, 'outside\n', { mode: 0o600 });
  const tokenFolder = join(state, DASHBOARD_TOKEN_FILE);
  await mkdir(join(tokenFolder, 'sub'), { recursive: true });
  await writeFile(join(tokenFolder, 'sub', 'file'), 'x');
  await symlink(outside, join(tokenFolder, 'link'));
  await symlink(join(outside, '..'), join(tokenFolder, 'linked-folder'));
  await assert.rejects(readToken(state), { code: 'invalid_token' });
  await prepareStateDir(state, UID);
  await assert.rejects(stat(tokenFolder), { code: 'ENOENT' });
  // Now missing: the dashboard makes a new token. The link's target is untouched.
  assert.equal(await readToken(state), undefined);
  assert.equal(await readFile(outside, 'utf8'), 'outside\n');

  // A folder whose content this user cannot remove (not root, who can): state_dir_unsafe naming it.
  if (UID !== 0) {
    await mkdir(join(tokenFolder, 'locked'), { recursive: true });
    await writeFile(join(tokenFolder, 'locked', 'file'), 'x');
    await chmod(join(tokenFolder, 'locked'), 0o500);
    try {
      await assert.rejects(prepareStateDir(state, UID), (error: FactoryError) => error.code === 'state_dir_unsafe' && error.message.includes(tokenFolder) && /cannot remove \(EACCES\)/.test(error.message));
    } finally {
      await chmod(join(tokenFolder, 'locked'), 0o700);
    }
  }
});

test('readTokenFile: a FIFO, a folder and a file over the size bound are no token; a missing file is none', async () => {
  const state = await folder('token-kinds');
  assert.equal(await readTokenFile(state, 'missing', invalid), undefined);
  await mkdir(join(state, 'dir'));
  await assert.rejects(readTokenFile(state, 'dir', invalid), { code: 'invalid_token' });
  await writeFile(join(state, 'big'), `${TOKEN}\n${' '.repeat(2048)}`, { mode: 0o600 });
  await assert.rejects(readTokenFile(state, 'big', invalid), { code: 'invalid_token' });
  execFileSync('mkfifo', ['-m', '600', join(state, 'fifo')]);
  await assert.rejects(readTokenFile(state, 'fifo', invalid), { code: 'invalid_token' });
});

test('readTokenFile: a socket at a token path, which cannot be opened (ENXIO), is no token for the dashboard, the MCP and the Redactor reads', async () => {
  const state = await folder('token-socket');
  const servers: Server[] = [];
  for (const file of [DASHBOARD_TOKEN_FILE, MCP_TOKEN_FILE]) {
    const server = createServer();
    await new Promise<void>((done) => server.listen(join(state, file), done));
    servers.push(server);
  }
  try {
    await assert.rejects(readTokenFile(state, DASHBOARD_TOKEN_FILE, invalid), { code: 'invalid_token' });
    await assert.rejects(readToken(state), { code: 'invalid_token' });
    await assert.rejects(readMcpToken(state), { code: 'invalid_mcp_token' });
    assert.deepEqual(await factoryTokens({ stateDir: state }), []);
  } finally {
    await Promise.all(servers.map((server) => new Promise((done) => server.close(done))));
  }
});

test('an mcp-token swapped for a link after ensureMcpToken is refused by the next read', async () => {
  const state = await folder('mcp-swap');
  await ensureMcpToken(state);
  const token = await readMcpToken(state);
  assert.match(token ?? '', /^[0-9a-f]{64}$/);
  const outside = join(await folder('mcp-swap-outside'), 'planted');
  await writeFile(outside, `${'d'.repeat(64)}\n`, { mode: 0o600 });
  await rm(join(state, MCP_TOKEN_FILE));
  await symlink(outside, join(state, MCP_TOKEN_FILE));
  await assert.rejects(readMcpToken(state), (error: FactoryError) => error.code === 'invalid_mcp_token' && !error.message.includes('d'.repeat(64)));
  // A regular file with group or other bits is refused too (the next sf serve start narrows it).
  await rm(join(state, MCP_TOKEN_FILE));
  await writeFile(join(state, MCP_TOKEN_FILE), `${token}\n`, { mode: 0o644 });
  await chmod(join(state, MCP_TOKEN_FILE), 0o644);
  await assert.rejects(readMcpToken(state), { code: 'invalid_mcp_token' });
  assert.equal(await readFile(join(state, MCP_TOKEN_FILE), 'utf8'), `${token}\n`);
});

test('factoryTokens: a 0644 token of the user\'s own is still returned for redaction; a linked one is not', async () => {
  const state = await folder('factory-tokens');
  await writeFile(join(state, DASHBOARD_TOKEN_FILE), `${TOKEN}\n`, { mode: 0o644 });
  await chmod(join(state, DASHBOARD_TOKEN_FILE), 0o644);
  const outside = join(await folder('factory-tokens-outside'), 'mcp');
  await writeFile(outside, `${'e'.repeat(64)}\n`, { mode: 0o600 });
  await symlink(outside, join(state, MCP_TOKEN_FILE));
  assert.deepEqual(await factoryTokens({ stateDir: state }), [TOKEN]);
});
