// The skill sources' registry and store (src/skill-source-registry.ts, src/skill-source-store.ts):
// the JSON Schema file pinned to the runtime schema byte for byte; the registry read as an owned
// 0600 regular file, never through a link, with malformed and duplicate entries refused; the
// offline read of a bare mirror refusing unsafe trees (links, submodules, unsafe or non-UTF-8
// names), missing objects and a missing SKILL.md; the exact content digest and the sealed bundle's
// layout and modes; reuse, tampering and concurrent publication; links at and above the settings
// and state folders and the plan folders' 0700.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { applySkillSourceBump, planSkillSourceBump } from '../src/skill-source-bump.js';
import {
  loadSkillSourceRegistry, pinSchema, type SkillSourcePin, skillSourceJsonSchema, SkillSourceLimitError, withRegistryLock, writeSkillSourceRegistry,
} from '../src/skill-source-registry.js';
import { contentDigest, materializeSkillSource, openMirror, readSkillFiles, verifyCommit } from '../src/skill-source-store.js';

const PACKAGE = fileURLToPath(new URL('../../', import.meta.url));
const ORIGIN = 'https://example.test/skills.git';
const GIT_ENV = {
  PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};

let temp: string;
let counter = 0;

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-skill-sources-')));
});

after(async () => {
  spawnSync('chmod', ['-R', 'u+w', temp]);
  await rm(temp, { recursive: true, force: true });
});

function git(mirror: string, args: string[], input?: Buffer | string): string {
  const result = spawnSync('git', [`--git-dir=${mirror}`, ...args], { env: GIT_ENV, input, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr.toString()}`);
  return result.stdout.toString('utf8').trim();
}

// A tree spec: a string or Buffer is a 100644 blob, { exec } a 100755 one, { mode, oid } a raw
// entry, any other object a subtree.
type Spec = { [name: string]: string | Buffer | { exec: string } | { mode: string; type: string; oid: string } | Spec };

function writeTree(mirror: string, spec: Spec): string {
  const lines = Object.entries(spec).map(([name, value]) => {
    if (typeof value === 'string' || Buffer.isBuffer(value)) {
      return `100644 blob ${git(mirror, ['hash-object', '-w', '--stdin'], value)}\t${name}`;
    }
    if ('exec' in value && typeof value.exec === 'string') {
      return `100755 blob ${git(mirror, ['hash-object', '-w', '--stdin'], value.exec)}\t${name}`;
    }
    if ('oid' in value && typeof value.oid === 'string') {
      return `${String(value.mode)} ${String(value.type)} ${value.oid}\t${name}`;
    }
    return `040000 tree ${writeTree(mirror, value as Spec)}\t${name}`;
  });
  return git(mirror, ['mktree'], lines.map((line) => `${line}\n`).join(''));
}

function commit(mirror: string, spec: Spec | string): string {
  const tree = typeof spec === 'string' ? spec : writeTree(mirror, spec);
  return git(mirror, ['commit-tree', tree, '-m', `c${counter++}`]);
}

interface Roots {
  configRoot: string;
  stateRoot: string;
  mirror: string;
}

async function roots(id = 'demo', format = 'sha1'): Promise<Roots> {
  const base = join(temp, `case-${counter++}`);
  const configRoot = join(base, 'config');
  const mirror = join(configRoot, 'skill-repositories', id);
  await mkdir(join(configRoot, 'skill-repositories'), { recursive: true });
  spawnSync('git', ['init', '-q', '--bare', `--object-format=${format}`, mirror], { env: GIT_ENV });
  git(mirror, ['config', 'remote.origin.url', ORIGIN]);
  return { configRoot, stateRoot: join(base, 'state'), mirror };
}

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

// The digest computed by hand: rows sorted by skill ID, then by path, as UTF-8 bytes.
function expectedDigest(rows: [string, string, string, string][]): string {
  const sorted = [...rows].sort((a, b) => Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0])) || Buffer.compare(Buffer.from(a[1]), Buffer.from(b[1])));
  return sha256(sorted.map((row) => `${JSON.stringify([row[0], row[1], row[2], sha256(row[3])])}\n`).join(''));
}

async function filesOf(r: Roots, sha: string, skills: Record<string, string>) {
  const mirror = await openMirror(r.configRoot, 'demo');
  await verifyCommit(mirror, sha);
  return readSkillFiles(mirror, sha, skills);
}

const SKILLS: Spec = {
  'README.md': 'outside',
  skills: {
    alpha: { 'SKILL.md': '# alpha\n', 'run.sh': { exec: '#!/bin/sh\n' }, lib: { 'z.txt': 'z', 'é.txt': 'accent' } },
    beta: { 'SKILL.md': '# beta\n' },
  },
};

test('the JSON Schema file is the runtime schema\'s, byte for byte: Draft 2020-12 and its $id', async () => {
  const schema = skillSourceJsonSchema();
  const file = await readFile(join(PACKAGE, 'workflows', 'skill-sources-v1.schema.json'), 'utf8');
  assert.equal(file, `${JSON.stringify(schema, null, 2)}\n`, 'workflows/skill-sources-v1.schema.json is stale: npm run workflow-schema');
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(schema.$id, 'urn:software-factory:skill-sources:v1');
});

// The JSON Schema's skills node applied to a map: the keywords that node uses, nothing else.
function skillsNodeAccepts(node: Record<string, unknown>, map: Record<string, string>): boolean {
  assert.deepEqual(Object.keys(node).sort(), ['additionalProperties', 'minProperties', 'propertyNames', 'type']);
  const names = new RegExp((node.propertyNames as { pattern: string }).pattern);
  const values = new RegExp((node.additionalProperties as { pattern: string }).pattern);
  return Object.keys(map).length >= (node.minProperties as number) && Object.entries(map).every(([key, value]) => names.test(key) && values.test(value));
}

test('the JSON Schema refuses an empty skills map, as the runtime schema does', () => {
  const schema = skillSourceJsonSchema() as { properties: { sources: { items: { properties: { skills: Record<string, unknown> } } } } };
  const node = schema.properties.sources.items.properties.skills;
  assert.equal(node.minProperties, 1);
  assert.equal(skillsNodeAccepts(node, {}), false);
  assert.equal(skillsNodeAccepts(node, { alpha: 'skills/alpha' }), true);
  assert.equal(skillsNodeAccepts(node, { alpha: '../x' }), false);
});

// Whether an origin is an HTTPS URL with a host and without userinfo, query or fragment, by the URL parser.
function isHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname !== '' && url.username === '' && url.password === '' && url.search === '' && url.hash === '';
  } catch { // not a URL: no origin
    return false;
  }
}

test('the JSON Schema and the runtime schema give every origin the same verdict, and refuse hosts a URL cannot have', () => {
  const schema = skillSourceJsonSchema() as { properties: { sources: { items: { properties: { origin: { type: string; pattern: string } } } } } };
  const node = schema.properties.sources.items.properties.origin;
  assert.deepEqual(Object.keys(node).sort(), ['pattern', 'type']);
  const published = new RegExp(node.pattern);
  const runtime = (value: string) => pinSchema.shape.origin.safeParse(value).success;
  const valid = [
    ORIGIN, 'https://example.test', 'https://example.test/', 'https://EXAMPLE.test.:443/a/b.git', 'https://a_b-c.example/x', 'https://-a-.example',
    'https://xn--r8jz45g.jp/x', 'https://a.1x', 'https://a.0xg', 'https://1.example', 'https://localhost', 'https://h:', 'https://h:0', 'https://h:65535',
    'https://h:000443', 'https://1.2.3.4', 'https://255.255.255.255.', 'https://0.0.0.0:8443/x', 'https://[::]', 'https://[::1]:443/x',
    'https://[2001:DB8::8:800:200c:417a]', 'https://[1:2:3:4:5:6:7:8]', 'https://[::ffff:1.2.3.4]', 'https://[1:2:3:4:5:6:1.2.3.4]', 'https://h/a%20b/~c',
  ];
  const invalid = [
    'https://:443', 'https://[broken]', 'https://[]', 'https://[::1', 'https://::1', 'https://[1:2:3:4:5:6:7:8:9]', 'https://[1::2::3]',
    'https://[::01.2.3.4]', 'https://[fe80::1%25eth0]', 'https://[v1.x]', 'https://', 'https:///x', 'https://h:65536', 'https://h:99999', 'https://h:x',
    'https://h::1', 'https://a.123', 'https://a.09', 'https://a.0x', 'https://a.0x1F/x', 'https://256.1.1.1', 'https://1.2.3', 'https://01.1.1.1',
    'https://1.2.3.4.5', 'https://a..b', 'https://.a', 'https://a.b..', 'https://a!b.example', 'https://a%41.example', 'https://例え.jp',
    'https://u@h', 'https://u:p@h/x', 'https://h/x?y', 'https://h/x#y', 'https://h/a b', 'https://h\\x', 'http://h', 'HTTPS://h', 'https://h\n',
  ];
  for (const value of valid) {
    assert.equal(published.test(value), true, `published schema refuses ${value}`);
    assert.equal(runtime(value), true, `runtime schema refuses ${value}`);
    assert.equal(isHttpsOrigin(value), true, `the URL parser refuses ${value}`);
  }
  for (const value of invalid) {
    assert.equal(published.test(value), false, `published schema accepts ${value}`);
    assert.equal(runtime(value), false, `runtime schema accepts ${value}`);
  }
  // Fixed-seed (xorshift32) sweeps: the two schemas agree, and what they accept the URL parser reads as
  // an origin; inside brackets they accept exactly the IPv6 addresses the URL parser accepts.
  let seed = 392;
  const next = (bound: number) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    seed >>>= 0;
    return Math.floor((seed / 2 ** 32) * bound);
  };
  const draw = (alphabet: readonly string[], length: number) => Array.from({ length }, () => alphabet[next(alphabet.length)]).join('');
  const hostish = ['a', 'Z', 'f', 'x', '0', '1', '2', '5', '6', '9', '-', '_', '.', '.', ':', ':', '[', ']', '/', '%', '@', '!', '?', '#', ' '];
  let accepted = 0;
  for (let round = 0; round < 20000; round += 1) {
    const value = `https://${draw(hostish, 1 + next(15))}`;
    assert.equal(published.test(value), runtime(value), JSON.stringify(value));
    if (published.test(value)) {
      accepted += 1;
      assert.equal(isHttpsOrigin(value), true, `the schemas accept ${JSON.stringify(value)}, which is no HTTPS origin`);
    }
  }
  assert.ok(accepted > 500, `the host sweep accepted only ${accepted} values`);
  const ipv6ish = ['0', '1', 'f', 'F', ':', ':', ':', '.', '2', '5', '%'];
  let addresses = 0;
  for (let round = 0; round < 20000; round += 1) {
    const value = `https://[${draw(ipv6ish, 2 + next(24))}]`;
    assert.equal(published.test(value), runtime(value), value);
    assert.equal(published.test(value), isHttpsOrigin(value), `the schemas and the URL parser disagree on ${value}`);
    addresses += published.test(value) ? 1 : 0;
  }
  assert.ok(addresses > 100, `the IPv6 sweep accepted only ${addresses} addresses`);
});

const PIN: SkillSourcePin = { id: 'demo', origin: ORIGIN, commit: 'a'.repeat(40), content_sha256: 'b'.repeat(64), skills: { alpha: 'skills/alpha', root: '.' } };

async function registryFile(data: unknown, mode = 0o600): Promise<string> {
  const configRoot = join(temp, `registry-${counter++}`);
  await mkdir(configRoot, { recursive: true });
  await writeFile(join(configRoot, 'skill-sources.json'), typeof data === 'string' ? data : JSON.stringify(data), { mode });
  await chmod(join(configRoot, 'skill-sources.json'), mode);
  return configRoot;
}

test('the registry: a valid file loads, no file is undefined, a 64-digit commit and the root directory are allowed', async () => {
  const valid = { schema_version: 1, revision: 1, sources: [PIN, { ...PIN, id: 'other', commit: 'c'.repeat(64), skills: { gamma: 'a/b c/d' } }] };
  assert.deepEqual(await loadSkillSourceRegistry(await registryFile(valid)), valid);
  assert.equal(await loadSkillSourceRegistry(join(temp, 'nothing-here')), undefined);
  assert.equal((await loadSkillSourceRegistry(await registryFile({ ...valid, revision: Number.MAX_SAFE_INTEGER })))?.revision, Number.MAX_SAFE_INTEGER);
});

test('the registry: malformed and duplicate entries are refused', async () => {
  const base = { schema_version: 1, revision: 1, sources: [PIN] };
  const pin = (change: Partial<Record<keyof SkillSourcePin, unknown>>) => ({ ...base, sources: [{ ...PIN, ...change }] });
  const bad: [string, unknown][] = [
    ['not JSON', '{'], ['version 2', { ...base, schema_version: 2 }], ['revision 0', { ...base, revision: 0 }], ['revision 1.5', { ...base, revision: 1.5 }],
    ['unsafe revision', { ...base, revision: Number.MAX_SAFE_INTEGER + 1 }], ['no sources', { schema_version: 1, revision: 1 }], ['extra key', { ...base, extra: 1 }],
    ['pin extra key', pin({ note: 'x' } as never)], ['no digest', { ...base, sources: [{ id: 'demo', origin: ORIGIN, commit: PIN.commit, skills: PIN.skills }] }],
    ['bad id', pin({ id: 'Demo' })], ['http', pin({ origin: 'http://example.test/x' })], ['userinfo', pin({ origin: 'https://u:p@example.test/x' })],
    ['user only', pin({ origin: 'https://u@example.test/x' })], ['query', pin({ origin: 'https://example.test/x?y=1' })], ['fragment', pin({ origin: 'https://example.test/x#y' })],
    ['no host', pin({ origin: 'https:///x' })], ['space', pin({ origin: 'https://example.test/a b' })], ['short commit', pin({ commit: 'a'.repeat(39) })],
    ['upper commit', pin({ commit: 'A'.repeat(40) })], ['41 digits', pin({ commit: 'a'.repeat(41) })], ['upper digest', pin({ content_sha256: 'B'.repeat(64) })],
    ['empty skills', pin({ skills: {} })], ['bad skill id', pin({ skills: { Alpha: 'a' } })], ['absolute', pin({ skills: { a: '/a' } })], ['empty', pin({ skills: { a: '' } })],
    ['empty component', pin({ skills: { a: 'a//b' } })], ['trailing slash', pin({ skills: { a: 'a/' } })], ['dot component', pin({ skills: { a: 'a/./b' } })],
    ['dot-dot', pin({ skills: { a: 'a/../b' } })], ['.git', pin({ skills: { a: '.git' } })], ['.GiT', pin({ skills: { a: 'x/.GiT/y' } })],
    ['backslash', pin({ skills: { a: 'a\\b' } })], ['control', pin({ skills: { a: 'a\nb' } })], ['DEL', pin({ skills: { a: 'a\u007fb' } })],
    ['duplicate source', { ...base, sources: [PIN, { ...PIN, skills: { other: 'x' } }] }],
    ['duplicate skill across sources', { ...base, sources: [PIN, { ...PIN, id: 'other' }] }],
  ];
  for (const [name, data] of bad) {
    await assert.rejects(loadSkillSourceRegistry(await registryFile(data)), /SkillSourceError|schema mismatch|not JSON/, name);
  }
  for (const ok of ['.gitx', 'a/.gitignore', 'git', 'a..b']) {
    assert.ok(await loadSkillSourceRegistry(await registryFile(pin({ skills: { a: ok } }))), ok);
  }
});

test('the registry: read only as an owned regular file of exactly mode 0600, never through a link; written at 0600', async () => {
  const valid = { schema_version: 1 as const, revision: 1, sources: [PIN] };
  for (const mode of [0o644, 0o400, 0o700, 0o4600]) {
    await assert.rejects(loadSkillSourceRegistry(await registryFile(valid, mode)), /wrong file mode/, mode.toString(8));
  }
  const linked = join(temp, `linked-${counter++}`);
  await mkdir(linked);
  await symlink(join(await registryFile(valid), 'skill-sources.json'), join(linked, 'skill-sources.json'));
  await assert.rejects(loadSkillSourceRegistry(linked), { code: 'ELOOP' });
  const dir = join(temp, `dir-${counter++}`);
  await mkdir(join(dir, 'skill-sources.json'), { recursive: true });
  await assert.rejects(loadSkillSourceRegistry(dir));
  const written = join(temp, `written-${counter++}`);
  await mkdir(written);
  const previous = process.umask(0);
  try {
    await writeSkillSourceRegistry(written, valid);
  } finally {
    process.umask(previous);
  }
  assert.equal((await lstat(join(written, 'skill-sources.json'))).mode & 0o7777, 0o600);
  assert.deepEqual(await loadSkillSourceRegistry(written), valid);
});

test('the content digest: one sorted JSON row per file, its mode and blob SHA-256; the files read offline from the mirror', async () => {
  const r = await roots();
  const sha = commit(r.mirror, SKILLS);
  const files = await filesOf(r, sha, { beta: 'skills/beta', alpha: 'skills/alpha' });
  assert.deepEqual(files.map((file) => [file.skill, file.path, file.mode, file.bytes.toString()]).sort(), [
    ['alpha', 'SKILL.md', '100644', '# alpha\n'], ['alpha', 'lib/z.txt', '100644', 'z'], ['alpha', 'lib/é.txt', '100644', 'accent'], ['alpha', 'run.sh', '100755', '#!/bin/sh\n'],
    ['beta', 'SKILL.md', '100644', '# beta\n'],
  ]);
  const digest = expectedDigest([
    ['beta', 'SKILL.md', '100644', '# beta\n'], ['alpha', 'run.sh', '100755', '#!/bin/sh\n'], ['alpha', 'lib/é.txt', '100644', 'accent'],
    ['alpha', 'SKILL.md', '100644', '# alpha\n'], ['alpha', 'lib/z.txt', '100644', 'z'],
  ]);
  assert.equal(contentDigest(files), digest);
  assert.equal(contentDigest([...files].reverse()), digest);
  const whole = commit(r.mirror, { 'SKILL.md': 'root' });
  assert.equal(contentDigest(await filesOf(r, whole, { top: '.' })), expectedDigest([['top', 'SKILL.md', '100644', 'root']]));
});

test('a sha256 mirror: 64-digit commits read, a 40-digit ID refused; and the reverse', async () => {
  const r = await roots('demo', 'sha256');
  const sha = commit(r.mirror, SKILLS);
  assert.equal(sha.length, 64);
  assert.equal((await filesOf(r, sha, { beta: 'skills/beta' })).length, 1);
  await assert.rejects(filesOf(r, sha.slice(0, 40), { beta: 'skills/beta' }), /object format/);
  const s1 = await roots();
  await assert.rejects(filesOf(s1, `${commit(s1.mirror, SKILLS)}${'0'.repeat(24)}`, { beta: 'skills/beta' }), /object format/);
});

test('unsafe trees are refused: links, submodules, unsafe or non-UTF-8 names, no SKILL.md, a skill directory that is a file or a link', async () => {
  const r = await roots();
  const blob = git(r.mirror, ['hash-object', '-w', '--stdin'], 'x');
  const sub = commit(r.mirror, { 'SKILL.md': 's' });
  const cases: [string, Spec, string][] = [
    ['symlink', { s: { 'SKILL.md': 'x', link: { mode: '120000', type: 'blob', oid: blob } } }, 'not a regular file'],
    ['SKILL.md link', { s: { 'SKILL.md': { mode: '120000', type: 'blob', oid: blob } } }, 'not a regular file'],
    ['submodule', { s: { 'SKILL.md': 'x', mod: { mode: '160000', type: 'commit', oid: sub } } }, 'not a regular file'],
    ['.git file', { s: { 'SKILL.md': 'x', '.Git': 'x' } }, 'unsafe path'],
    ['.git dir', { s: { 'SKILL.md': 'x', '.GIT': { config: 'x' } } }, 'unsafe path'],
    ['dot-dot', { s: { 'SKILL.md': 'x', '..': 'x' } }, 'unsafe path'],
    ['backslash', { s: { 'SKILL.md': 'x', 'a\\b': 'x' } }, 'unsafe path'],
    ['control', { s: { 'SKILL.md': 'x', 'a\u0001b': 'x' } }, 'unsafe path'],
    ['no SKILL.md', { s: { 'skill.md': 'x' } }, 'no SKILL.md'],
    ['SKILL.md in a subfolder only', { s: { d: { 'SKILL.md': 'x' } } }, 'no SKILL.md'],
    ['SKILL.md a folder', { s: { 'SKILL.md': { x: 'y' } } }, 'no SKILL.md'],
    ['skill dir a file', { s: 'x' }, 'cannot be listed'],
    ['skill dir missing', { t: { 'SKILL.md': 'x' } }, 'cannot be listed'],
  ];
  for (const [name, spec, message] of cases) {
    await assert.rejects(filesOf(r, commit(r.mirror, spec), { s: 's' }), new RegExp(message), name);
  }
  const linkDir = commit(r.mirror, { real: { 'SKILL.md': 'x' }, s: { mode: '120000', type: 'blob', oid: git(r.mirror, ['hash-object', '-w', '--stdin'], 'real') } });
  await assert.rejects(filesOf(r, linkDir, { s: 's' }), /cannot be listed/, 'a skill directory that is a link');
  const latin1 = Buffer.concat([Buffer.from(`100644 blob ${blob}\tSKILL.md\n100644 blob ${blob}\t`), Buffer.from([0xe9]), Buffer.from('\n')]);
  const badName = commit(r.mirror, writeTree(r.mirror, { s: { mode: '040000', type: 'tree', oid: git(r.mirror, ['mktree'], latin1) } }));
  await assert.rejects(filesOf(r, badName, { s: 's' }), /not UTF-8/);
});

test('a name starting with U+FEFF keeps its bytes: it cannot stand in for SKILL.md, and its digest row is the Git path', async () => {
  const r = await roots();
  const bom = '﻿SKILL.md';
  await assert.rejects(filesOf(r, commit(r.mirror, { s: { [bom]: 'x' } }), { s: 's' }), /no SKILL.md/);
  const files = await filesOf(r, commit(r.mirror, { s: { 'SKILL.md': 'real', [bom]: 'bom' } }), { s: 's' });
  assert.deepEqual(files.map((file) => [file.path, file.bytes.toString()]).sort(), [['SKILL.md', 'real'], [bom, 'bom']]);
  assert.equal(contentDigest(files), expectedDigest([['s', 'SKILL.md', '100644', 'real'], ['s', bom, '100644', 'bom']]));
});

test('missing objects and a tag or tree ID are refused; no object is fetched', async () => {
  const r = await roots();
  const sha = commit(r.mirror, { s: { 'SKILL.md': 'x', 'gone.txt': 'will be removed' } });
  const gone = git(r.mirror, ['hash-object', '--stdin'], 'will be removed');
  await unlink(join(r.mirror, 'objects', gone.slice(0, 2), gone.slice(2)));
  await assert.rejects(filesOf(r, sha, { s: 's' }), /missing blob/);
  const treeless = commit(r.mirror, { s: { 'SKILL.md': 'y', d: { 'f.txt': 'subtree goes' } } });
  const subtree = git(r.mirror, ['rev-parse', `${treeless}:s/d`]);
  await unlink(join(r.mirror, 'objects', subtree.slice(0, 2), subtree.slice(2)));
  await assert.rejects(filesOf(r, treeless, { s: 's' }), /cannot be listed/);
  await assert.rejects(filesOf(r, 'f'.repeat(40), { s: 's' }), /git failed/);
  const tree = git(r.mirror, ['rev-parse', `${sha}^{tree}`]);
  await assert.rejects(filesOf(r, tree, { s: 's' }), /not a commit/);
  git(r.mirror, ['tag', '-a', 'v1', '-m', 'v1', sha]);
  await assert.rejects(filesOf(r, git(r.mirror, ['rev-parse', 'v1']), { s: 's' }), /not a commit/);
});

test('a blob over the limit is refused with its kind; at the limit it is read', async () => {
  const r = await roots();
  const at = await filesOf(r, commit(r.mirror, { s: { 'SKILL.md': 'x', big: Buffer.alloc(1_048_576, 0x61) } }), { s: 's' });
  assert.equal(at.find((file) => file.path === 'big')?.bytes.length, 1_048_576);
  await assert.rejects(filesOf(r, commit(r.mirror, { s: { 'SKILL.md': 'x', big: Buffer.alloc(1_048_577, 0x61) } }), { s: 's' }), (error: unknown) => {
    assert.ok(error instanceof SkillSourceLimitError);
    assert.equal(error.message, 'blob exceeds 1048576 bytes.');
    return true;
  });
});

async function modes(root: string, prefix = ''): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const name of (await readdir(root)).sort()) {
    const info = await lstat(join(root, name));
    found[`${prefix}${name}`] = `${info.isDirectory() ? 'd' : info.isFile() ? 'f' : '?'}${(info.mode & 0o7777).toString(8)}`;
    if (info.isDirectory()) {
      Object.assign(found, await modes(join(root, name), `${prefix}${name}/`));
    }
  }
  return found;
}

async function demoPin(r: Roots, spec: Spec = SKILLS, skills: Record<string, string> = { alpha: 'skills/alpha', beta: 'skills/beta' }) {
  const sha = commit(r.mirror, spec);
  return { id: 'demo', commit: sha, content_sha256: contentDigest(await filesOf(r, sha, skills)), skills };
}

test('materialize: the sealed layout at <state>/skill-sources/<id>/<commit>/<digest>/<skill>/, directories and executables 0555, files 0444', async () => {
  const r = await roots();
  const pin = await demoPin(r);
  const result = await materializeSkillSource(pin, r);
  const root = join(r.stateRoot, 'skill-sources', 'demo', pin.commit, pin.content_sha256);
  assert.deepEqual(result, { pin, directories: { alpha: join(root, 'alpha'), beta: join(root, 'beta') } });
  assert.equal((await lstat(root)).mode & 0o7777, 0o555);
  assert.deepEqual(await modes(root), {
    alpha: 'd555', 'alpha/SKILL.md': 'f444', 'alpha/lib': 'd555', 'alpha/lib/z.txt': 'f444', 'alpha/lib/é.txt': 'f444', 'alpha/run.sh': 'f555', beta: 'd555', 'beta/SKILL.md': 'f444',
  });
  assert.equal(await readFile(join(root, 'alpha', 'lib', 'é.txt'), 'utf8'), 'accent');
  assert.deepEqual(await readdir(join(r.stateRoot, 'skill-sources', 'demo', pin.commit)), [pin.content_sha256]);
  // Reuse: verified on disk, no mirror needed.
  await rm(r.mirror, { recursive: true });
  assert.deepEqual(await materializeSkillSource(pin, r), result);
  const withOrigin = { ...pin, origin: ORIGIN };
  assert.deepEqual((await materializeSkillSource(withOrigin, r)).pin, withOrigin);
});

test('materialize refuses a wrong digest or an invalid pin and publishes nothing', async () => {
  const r = await roots();
  const pin = await demoPin(r);
  await assert.rejects(materializeSkillSource({ ...pin, content_sha256: 'e'.repeat(64) }, r), /digest differs/);
  await assert.rejects(materializeSkillSource({ ...pin, skills: { alpha: '../x' } }, r), /invalid pin/);
  await assert.rejects(materializeSkillSource({ ...pin, id: 'Bad' }, r), /invalid pin/);
  assert.deepEqual(await readdir(join(r.stateRoot, 'skill-sources', 'demo', pin.commit)), []);
});

test('materialize refuses a tampered bundle and leaves it in place: changed bytes, a mode, an extra or missing file, a link, an empty folder', async () => {
  const tampers: [string, (root: string) => Promise<void>][] = [
    ['bytes', async (root) => {
      await chmod(join(root, 'beta', 'SKILL.md'), 0o644);
      await writeFile(join(root, 'beta', 'SKILL.md'), '# changed\n');
      await chmod(join(root, 'beta', 'SKILL.md'), 0o444);
    }],
    ['file mode', (root) => chmod(join(root, 'alpha', 'run.sh'), 0o444)],
    ['writable file', (root) => chmod(join(root, 'beta', 'SKILL.md'), 0o644)],
    ['folder mode', (root) => chmod(join(root, 'alpha', 'lib'), 0o755)],
    ['root mode', (root) => chmod(root, 0o755)],
    ['extra file', async (root) => {
      await chmod(join(root, 'beta'), 0o755);
      await writeFile(join(root, 'beta', 'extra'), 'x', { mode: 0o444 });
      await chmod(join(root, 'beta'), 0o555);
    }],
    ['missing file', async (root) => {
      await chmod(join(root, 'alpha', 'lib'), 0o755);
      await unlink(join(root, 'alpha', 'lib', 'z.txt'));
      await chmod(join(root, 'alpha', 'lib'), 0o555);
    }],
    ['link', async (root) => {
      await chmod(join(root, 'beta'), 0o755);
      await unlink(join(root, 'beta', 'SKILL.md'));
      await symlink(join(root, 'alpha', 'SKILL.md'), join(root, 'beta', 'SKILL.md'));
      await chmod(join(root, 'beta'), 0o555);
    }],
    ['empty folder', async (root) => {
      await chmod(join(root, 'beta'), 0o755);
      await mkdir(join(root, 'beta', 'empty'), { mode: 0o555 });
      await chmod(join(root, 'beta'), 0o555);
    }],
    ['extra skill', async (root) => {
      await chmod(root, 0o755);
      await mkdir(join(root, 'gamma'), { mode: 0o555 });
      await chmod(root, 0o555);
    }],
  ];
  for (const [name, tamper] of tampers) {
    const r = await roots();
    const pin = await demoPin(r);
    const { directories } = await materializeSkillSource(pin, r);
    const root = join(directories.alpha!, '..');
    await tamper(root);
    const before = await modes(root);
    await assert.rejects(materializeSkillSource(pin, r), /SkillSourceError|differs|sealed|empty/, name);
    assert.deepEqual(await modes(root), before, `${name}: left as it was`);
  }
});

test('materialize keeps a prior bundle when a pin moves on, and concurrent publications agree with no leftovers', async () => {
  const r = await roots();
  const first = await demoPin(r);
  const second = await demoPin(r, { skills: { alpha: { 'SKILL.md': '# alpha 2\n' }, beta: { 'SKILL.md': '# beta\n' } } });
  const firstRoot = join((await materializeSkillSource(first, r)).directories.alpha!, '..');
  const results = await Promise.all(Array.from({ length: 6 }, () => materializeSkillSource(second, r)));
  assert.equal(new Set(results.map((result) => JSON.stringify(result))).size, 1);
  assert.deepEqual(await readdir(join(r.stateRoot, 'skill-sources', 'demo', second.commit)), [second.content_sha256]);
  assert.equal(await readFile(join(firstRoot, 'alpha', 'SKILL.md'), 'utf8'), '# alpha\n');
  const files = await filesOf(r, second.commit, second.skills);
  const fresh = await roots();
  const raced = await Promise.all(Array.from({ length: 6 }, () => materializeSkillSource(second, fresh, files)));
  assert.equal(new Set(raced.map((result) => JSON.stringify(result))).size, 1);
  assert.deepEqual(await readdir(join(fresh.stateRoot, 'skill-sources', 'demo', second.commit)), [second.content_sha256]);
});

test('materialize refuses a link where the state folders should be', async () => {
  const r = await roots();
  const pin = await demoPin(r);
  const elsewhere = join(temp, `elsewhere-${counter++}`);
  await mkdir(elsewhere);
  await mkdir(r.stateRoot, { recursive: true });
  await symlink(elsewhere, join(r.stateRoot, 'skill-sources'));
  await assert.rejects(materializeSkillSource(pin, r), /owned directory/);
  assert.deepEqual(await readdir(elsewhere), []);
});

// A registered source and a later commit to bump it to.
async function registered(r: Roots): Promise<{ pin: SkillSourcePin; next: string }> {
  const pin = { ...(await demoPin(r)), origin: ORIGIN };
  await writeSkillSourceRegistry(r.configRoot, { schema_version: 1, revision: 1, sources: [pin] });
  const next = commit(r.mirror, { ...SKILLS, skills: { ...(SKILLS.skills as Spec), beta: { 'SKILL.md': '# beta 2\n' } } });
  return { pin, next };
}

const LINK = /a link or a file/;

test('a link at the settings or the state folder is refused: the registry, its lock, the mirror, a bundle, a plan and its approval', async () => {
  const r = await roots();
  const { pin, next } = await registered(r);
  const registryBefore = await readFile(join(r.configRoot, 'skill-sources.json'));
  const config = join(temp, `config-link-${counter++}`);
  await symlink(r.configRoot, config);
  await assert.rejects(loadSkillSourceRegistry(config), LINK);
  await assert.rejects(withRegistryLock(config, async () => 'ran'), LINK);
  await assert.rejects(openMirror(config, 'demo'), LINK);
  await assert.rejects(materializeSkillSource(pin, { configRoot: config, stateRoot: r.stateRoot }), LINK);
  await assert.rejects(planSkillSourceBump('T-1', 'demo', next, { configRoot: config, stateRoot: r.stateRoot }), LINK);
  const file = join(temp, `config-file-${counter++}`);
  await writeFile(file, 'x');
  await assert.rejects(loadSkillSourceRegistry(file), LINK);
  const elsewhere = join(temp, `state-elsewhere-${counter++}`);
  await mkdir(elsewhere);
  const state = join(temp, `state-link-${counter++}`);
  await symlink(elsewhere, state);
  await assert.rejects(materializeSkillSource(pin, { configRoot: r.configRoot, stateRoot: state }), LINK);
  await assert.rejects(planSkillSourceBump('T-1', 'demo', next, { configRoot: r.configRoot, stateRoot: state }), LINK);
  assert.deepEqual(await readdir(elsewhere), []);
  const planned = await planSkillSourceBump('T-1', 'demo', next, r);
  const linkedState = join(temp, `state-link-${counter++}`);
  await symlink(r.stateRoot, linkedState);
  await assert.rejects(applySkillSourceBump('T-1', planned.plan_sha256, { configRoot: r.configRoot, stateRoot: linkedState }), LINK);
  await assert.rejects(applySkillSourceBump('T-1', planned.plan_sha256, { configRoot: config, stateRoot: r.stateRoot }), LINK);
  // The ticket's folder a link to the real one: refused on approval and on re-planning.
  const tickets = join(r.stateRoot, 'skill-source-plans');
  await rename(join(tickets, 'T-1'), join(tickets, 'T-1-real'));
  await symlink(join(tickets, 'T-1-real'), join(tickets, 'T-1'));
  await assert.rejects(applySkillSourceBump('T-1', planned.plan_sha256, r), LINK);
  await assert.rejects(planSkillSourceBump('T-1', 'demo', next, r), LINK);
  assert.deepEqual(await readFile(join(r.configRoot, 'skill-sources.json')), registryBefore);
});

test('a link or a file above the settings or the state folder is refused, and nothing is made through it', async () => {
  const r = await roots();
  const { pin, next } = await registered(r);
  const planned = await planSkillSourceBump('T-1', 'demo', next, r);
  const registryBefore = await readFile(join(r.configRoot, 'skill-sources.json'));
  const above = join(temp, `above-${counter++}`);
  await symlink(dirname(r.configRoot), above); // the real case folder, holding config/ and state/
  const config = join(above, 'config');
  const state = join(above, 'state');
  const ABOVE = /a link or a file above the folder/;
  await assert.rejects(loadSkillSourceRegistry(config), ABOVE);
  await assert.rejects(withRegistryLock(config, async () => 'ran'), ABOVE);
  await assert.rejects(openMirror(config, 'demo'), ABOVE);
  await assert.rejects(materializeSkillSource(pin, { configRoot: r.configRoot, stateRoot: state }), ABOVE);
  await assert.rejects(planSkillSourceBump('T-2', 'demo', next, { configRoot: r.configRoot, stateRoot: state }), ABOVE);
  await assert.rejects(planSkillSourceBump('T-2', 'demo', next, { configRoot: config, stateRoot: r.stateRoot }), ABOVE);
  await assert.rejects(applySkillSourceBump('T-1', planned.plan_sha256, { configRoot: r.configRoot, stateRoot: state }), ABOVE);
  await assert.rejects(applySkillSourceBump('T-1', planned.plan_sha256, { configRoot: config, stateRoot: r.stateRoot }), ABOVE);
  // Missing roots under a linked folder: refused before either root is made through the link.
  const target = join(temp, `above-target-${counter++}`);
  await mkdir(target);
  const linked = join(temp, `above-link-${counter++}`);
  await symlink(target, linked);
  await assert.rejects(withRegistryLock(join(linked, 'config'), async () => 'ran'), ABOVE);
  await assert.rejects(materializeSkillSource(pin, { configRoot: r.configRoot, stateRoot: join(linked, 'deep', 'state') }), ABOVE);
  assert.deepEqual(await readdir(target), []);
  // A file where a folder above the root should be.
  const file = join(temp, `above-file-${counter++}`);
  await writeFile(file, 'x');
  await assert.rejects(loadSkillSourceRegistry(join(file, 'config')), ABOVE);
  await assert.rejects(materializeSkillSource(pin, { configRoot: r.configRoot, stateRoot: join(file, 'state') }), ABOVE);
  assert.deepEqual(await readFile(join(r.configRoot, 'skill-sources.json')), registryBefore);
  assert.equal(await applySkillSourceBump('T-1', planned.plan_sha256, r), 2);
});

test('plan folders: made or set to 0700 by planning; at any other mode, approval is refused until they are 0700 again', async () => {
  const r = await roots();
  const { next } = await registered(r);
  const plans = join(r.stateRoot, 'skill-source-plans');
  const ticket = join(plans, 'T-1');
  await mkdir(ticket, { recursive: true });
  await chmod(plans, 0o755);
  await chmod(ticket, 0o777);
  const planned = await planSkillSourceBump('T-1', 'demo', next, r);
  assert.deepEqual([(await lstat(plans)).mode & 0o7777, (await lstat(ticket)).mode & 0o7777], [0o700, 0o700]);
  const fresh = await roots();
  const other = await registered(fresh);
  const previous = process.umask(0o022);
  try {
    await planSkillSourceBump('T-2', 'demo', other.next, fresh);
  } finally {
    process.umask(previous);
  }
  const freshPlans = join(fresh.stateRoot, 'skill-source-plans');
  assert.deepEqual([(await lstat(freshPlans)).mode & 0o7777, (await lstat(join(freshPlans, 'T-2'))).mode & 0o7777], [0o700, 0o700]);
  for (const [dir, mode] of [[plans, 0o750], [ticket, 0o755], [plans, 0o1700], [ticket, 0o500]] as const) {
    await chmod(dir, mode);
    await assert.rejects(applySkillSourceBump('T-1', planned.plan_sha256, r), /wrong mode/, `${dir} ${mode.toString(8)}`);
    await chmod(dir, 0o700);
  }
  assert.equal((await loadSkillSourceRegistry(r.configRoot))?.revision, 1);
  assert.equal(await applySkillSourceBump('T-1', planned.plan_sha256, r), 2);
});
