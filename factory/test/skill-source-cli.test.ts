// sf workflow skill-sources (src/skill-source-cli.ts, src/skill-source-bump.ts), the built CLI run
// with its own settings, state, home and skills folders and bare mirrors made here: the help, exit
// codes 0, 1 and 2 and the one-line diagnostics that name no supplied value; registration against
// absent, partial and full inventories (provenance, files, bytes, executable bits, links,
// malformed lock files), the atomic refusal of a registered source, the registry's mode; isolation
// from the user's Git configuration and replace objects; materialization; a bump's plan (text and
// binary patches, identical re-planning, no activation, the package's modes) and its application
// (wrong ticket or hash, tampering, staleness, concurrent applies, a failed publication and its
// retry, the prior bundle kept); and each byte limit at equality and one byte over.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PATCH_ARGS } from '../src/skill-source-bump.js';
import { contentDigest, openMirror, readSkillFiles } from '../src/skill-source-store.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const ORIGIN = 'https://example.test/skills.git';
const GIT_ENV = {
  PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1', GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};
const MiB = 1_048_576;

let temp: string;
let counter = 0;

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-skill-source-cli-')));
});

after(async () => {
  spawnSync('chmod', ['-R', 'u+w', temp]);
  await rm(temp, { recursive: true, force: true });
});

function gitRaw(mirror: string, args: string[], input?: Buffer | string): Buffer {
  const result = spawnSync('git', [`--git-dir=${mirror}`, ...args], { env: GIT_ENV, input, maxBuffer: 64 * MiB });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr.toString()}`);
  return result.stdout;
}
const git = (mirror: string, args: string[], input?: Buffer | string): string => gitRaw(mirror, args, input).toString('utf8').trim();

type Spec = { [name: string]: string | Buffer | { exec: string } | Spec };

function writeTree(mirror: string, spec: Spec): string {
  const lines = Object.entries(spec).map(([name, value]) => {
    if (typeof value === 'string' || Buffer.isBuffer(value)) {
      return `100644 blob ${git(mirror, ['hash-object', '-w', '--stdin'], value)}\t${name}`;
    }
    if ('exec' in value && typeof value.exec === 'string') {
      return `100755 blob ${git(mirror, ['hash-object', '-w', '--stdin'], value.exec)}\t${name}`;
    }
    return `040000 tree ${writeTree(mirror, value as Spec)}\t${name}`;
  });
  return git(mirror, ['mktree'], lines.map((line) => `${line}\n`).join(''));
}

const commit = (mirror: string, spec: Spec | string): string => git(mirror, ['commit-tree', typeof spec === 'string' ? spec : writeTree(mirror, spec), '-m', `c${counter++}`]);

interface Box {
  base: string;
  configRoot: string;
  stateRoot: string;
  home: string;
  skillsDir: string;
}

async function box(): Promise<Box> {
  const base = join(temp, `box-${counter++}`);
  const home = join(base, 'home');
  await mkdir(home, { recursive: true });
  return { base, configRoot: join(base, 'config'), stateRoot: join(base, 'state'), home, skillsDir: join(home, '.agents', 'skills') };
}

async function mirror(b: Box, id = 'demo', origin = ORIGIN): Promise<string> {
  const path = join(b.configRoot, 'skill-repositories', id);
  await mkdir(join(b.configRoot, 'skill-repositories'), { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', '--bare', path], { env: GIT_ENV }).status, 0);
  git(path, ['config', 'remote.origin.url', origin]);
  return path;
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

const env = (b: Box): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: b.home, XDG_CONFIG_HOME: join(b.home, '.config'), SF_CONFIG_DIR: b.configRoot, SF_STATE_DIR: b.stateRoot, SF_SKILLS_DIR: b.skillsDir,
});

function sf(b: Box, args: string[]): Run {
  const result = spawnSync(process.execPath, [CLI, 'workflow', 'skill-sources', ...args], { cwd: b.base, env: env(b), encoding: 'utf8', timeout: 120_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function sfAsync(b: Box, args: string[]): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'workflow', 'skill-sources', ...args], { cwd: b.base, env: env(b) });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });
}

async function registration(b: Box, sources: unknown[], extra: Record<string, unknown> = {}): Promise<string> {
  const file = join(b.base, `registration-${counter++}.json`);
  await writeFile(file, JSON.stringify({ schema_version: 1, sources, ...extra }));
  return file;
}

const source = (sha: string, skills: Record<string, string> = { alpha: 'skills/alpha', beta: 'skills/beta' }, id = 'demo', origin = ORIGIN) => ({ id, origin, commit: sha, skills });

const SKILLS: Spec = {
  'README.md': 'outside',
  skills: {
    alpha: { 'SKILL.md': '# alpha\n', 'run.sh': { exec: '#!/bin/sh\necho alpha\n' }, lib: { 'notes.txt': 'notes\n' } },
    beta: { 'SKILL.md': '# beta\n' },
  },
};

const failed = (run: Run, line: string): void => {
  assert.equal(run.stderr, `sf: skill-sources: ${line}\n`);
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
};

const ok = (run: Run): void => {
  assert.equal(run.stderr, '');
  assert.equal(run.status, 0);
};

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const registryBytes = (b: Box): Promise<Buffer> => readFile(join(b.configRoot, 'skill-sources.json'));
const registry = async (b: Box) => JSON.parse((await registryBytes(b)).toString()) as { revision: number; sources: { id: string; commit: string; content_sha256: string }[] };
const mode = async (path: string): Promise<number> => (await lstat(path)).mode & 0o7777;

async function digestOf(b: Box, id: string, sha: string, skills: Record<string, string>): Promise<string> {
  return contentDigest(await readSkillFiles(await openMirror(b.configRoot, id), sha, skills));
}

// The patch from a to b as Git makes it with the bump's options and no user configuration.
const patchOf = (path: string, a: string, b: string): Buffer => gitRaw(path, ['-c', 'core.attributesFile=/dev/null', ...PATCH_ARGS, a, b, '--']);

test('sf help lists the four commands; wrong arguments are a usage error, exit 2', async () => {
  const b = await box();
  const help = spawnSync(process.execPath, [CLI, 'help'], { env: env(b), encoding: 'utf8' });
  assert.equal(help.status, 0);
  for (const line of ['sf workflow skill-sources register <file>', 'sf workflow skill-sources materialize <source>', 'sf workflow skill-sources plan-bump <ticket> <source> <commit>', 'sf workflow skill-sources apply-bump <ticket> --approve <plan-sha256>']) {
    assert.ok(help.stdout.includes(`  ${line} `), line);
  }
  const bad = [[], ['bogus'], ['register'], ['register', 'a', 'b'], ['register', ''], ['materialize'], ['materialize', 'Demo'], ['plan-bump', 'T-1', 'demo'],
    ['plan-bump', 'T-1', 'demo', 'abc'], ['plan-bump', '-x', 'demo', 'a'.repeat(40)], ['plan-bump', 'T-1', 'demo', 'A'.repeat(40)], ['apply-bump', 'T-1', 'a'.repeat(64)],
    ['apply-bump', 'T-1', '--approve', 'a'.repeat(63)], ['apply-bump', 'T-1', '--approve', 'a'.repeat(64), 'x'], ['apply-bump', '--approve', 'a'.repeat(64), 'T-1']];
  for (const args of bad) {
    const run = sf(b, args);
    assert.equal(run.status, 2, args.join(' '));
    assert.ok(run.stderr.startsWith('sf: invalid workflow skill-sources arguments.\n\nUsage:'), args.join(' '));
  }
});

test('register: absent inventories, verified Git alone; the registry at revision 1 then 2, mode 0600; a registered source refuses the whole file', async () => {
  const b = await box();
  const path = await mirror(b);
  const sha = commit(path, SKILLS);
  const previous = process.umask(0);
  let first: Run;
  try {
    first = sf(b, ['register', await registration(b, [source(sha)])]);
  } finally {
    process.umask(previous);
  }
  ok(first);
  assert.equal(first.stdout, '');
  assert.equal(await mode(join(b.configRoot, 'skill-sources.json')), 0o600);
  assert.deepEqual(await registry(b), { schema_version: 1, revision: 1, sources: [{ ...source(sha), content_sha256: await digestOf(b, 'demo', sha, source(sha).skills) }] });
  const other = await mirror(b, 'other', 'https://example.test/other');
  const otherSha = commit(other, { 'SKILL.md': '# root skill\n' });
  ok(sf(b, ['register', await registration(b, [source(otherSha, { gamma: '.' }, 'other', 'https://example.test/other')])]));
  assert.equal((await registry(b)).revision, 2);
  const before = await registryBytes(b);
  const third = await mirror(b, 'third');
  const thirdSha = commit(third, SKILLS);
  const both = await registration(b, [source(thirdSha, { delta: 'skills/beta' }, 'third'), source(sha, { epsilon: 'skills/beta' })]);
  failed(sf(b, ['register', both]), 'Registration failed.');
  failed(sf(b, ['register', await registration(b, [source(thirdSha, { alpha: 'skills/beta' }, 'third')])]), 'Registration failed.');
  assert.deepEqual(await registryBytes(b), before);
  ok(sf(b, ['register', await registration(b, [source(thirdSha, { delta: 'skills/beta' }, 'third')])]));
  assert.equal((await registry(b)).revision, 3);
});

test('register: concurrent registrations each land once, none lost; the same source twice at once lands once', async () => {
  const b = await box();
  const files: string[] = [];
  for (const id of ['one', 'two', 'three']) {
    const sha = commit(await mirror(b, id), SKILLS);
    files.push(await registration(b, [source(sha, { [`${id}-a`]: 'skills/alpha' }, id)]));
  }
  const runs = await Promise.all(files.map((file) => sfAsync(b, ['register', file])));
  assert.deepEqual(runs.map((run) => [run.status, run.stderr]), [[0, ''], [0, ''], [0, '']]);
  const after = await registry(b);
  assert.equal(after.revision, 3);
  assert.deepEqual(after.sources.map((pin) => pin.id).sort(), ['one', 'three', 'two']);
  const same = await box();
  const file = await registration(same, [source(commit(await mirror(same), SKILLS))]);
  const twice = await Promise.all([sfAsync(same, ['register', file]), sfAsync(same, ['register', file])]);
  assert.deepEqual(twice.map((run) => run.status).sort(), [0, 1]);
  assert.equal((await registry(same)).revision, 1);
});

test('register refuses a malformed file, a wrong mirror or origin, naming none of the values supplied', async () => {
  const b = await box();
  const path = await mirror(b);
  const sha = commit(path, SKILLS);
  const secretOrigin = 'https://example.test/secret-name';
  const cases: [string, () => Promise<string>][] = [
    ['not JSON', async () => { const file = join(b.base, 'bad.json'); await writeFile(file, '{'); return file; }],
    ['no sources', () => registration(b, [])],
    ['a digest given', () => registration(b, [{ ...source(sha), content_sha256: 'a'.repeat(64) }])],
    ['version 2', () => registration(b, [source(sha)], { schema_version: 2 })],
    ['duplicate source', () => registration(b, [source(sha, { alpha: 'skills/alpha' }), source(sha, { beta: 'skills/beta' })])],
    ['duplicate skill', () => registration(b, [source(sha, { alpha: 'skills/alpha' }), source(sha, { alpha: 'skills/beta' }, 'other')])],
    ['another origin', () => registration(b, [source(sha, undefined, 'demo', secretOrigin)])],
    ['no mirror', () => registration(b, [source(sha, undefined, 'nomirror')])],
    ['unknown commit', () => registration(b, [source('f'.repeat(40))])],
    ['missing file', async () => join(b.base, 'no-such-file.json')],
  ];
  for (const [name, file] of cases) {
    const run = sf(b, ['register', await file()]);
    failed(run, 'Registration failed.');
    assert.ok(!run.stderr.includes('secret-name') && !run.stderr.includes(b.base), name);
  }
  git(path, ['config', '--add', 'remote.origin.url', ORIGIN]);
  failed(sf(b, ['register', await registration(b, [source(sha)])]), 'Registration failed.');
  git(path, ['config', '--unset-all', 'remote.origin.url']);
  failed(sf(b, ['register', await registration(b, [source(sha)])]), 'Registration failed.');
  git(path, ['config', 'remote.origin.url', ORIGIN]);
  const link = join(b.base, 'link.json');
  await symlink(await registration(b, [source(sha)]), link);
  failed(sf(b, ['register', link]), 'Registration failed.');
  await assert.rejects(lstat(join(b.configRoot, 'skill-sources.json')), { code: 'ENOENT' });
  ok(sf(b, ['register', await registration(b, [source(sha)])]));
});

// Installs the pinned skills as the skills tool would: their folders and lock entries.
async function install(b: Box, skills: Record<string, Spec>, entries: Record<string, unknown>): Promise<void> {
  const write = async (dir: string, spec: Spec): Promise<void> => {
    await mkdir(dir, { recursive: true });
    for (const [name, value] of Object.entries(spec)) {
      if (typeof value === 'string' || Buffer.isBuffer(value)) {
        await writeFile(join(dir, name), value, { mode: 0o644 });
      } else if ('exec' in value && typeof value.exec === 'string') {
        await writeFile(join(dir, name), value.exec, { mode: 0o755 });
        await chmod(join(dir, name), 0o755);
      } else {
        await write(join(dir, name), value as Spec);
      }
    }
  };
  await mkdir(b.skillsDir, { recursive: true });
  for (const [name, spec] of Object.entries(skills)) {
    await write(join(b.skillsDir, name), spec);
  }
  await writeFile(join(b.skillsDir, '..', '.skill-lock.json'), JSON.stringify({ version: 3, skills: entries }));
}

const ALPHA = (SKILLS.skills as Spec).alpha as Spec;
const BETA = (SKILLS.skills as Spec).beta as Spec;

test('register checks the installed skills: both inventories or neither, provenance, files, bytes and executable bits; links and malformed lock files refused', async () => {
  const entry = (dir: string, extra: Record<string, unknown> = {}) => ({ source: 'example/skills', sourceUrl: ORIGIN, skillPath: `${dir}/SKILL.md`, skillFolderHash: 'not-checked', ...extra });
  type Case = [string, (b: Box, sha: string) => Promise<void>, boolean];
  const cases: Case[] = [
    ['both match', (b) => install(b, { alpha: ALPHA, beta: BETA }, { alpha: entry('skills/alpha'), beta: entry('skills/beta') }), true],
    ['both match, commit given', (b, sha) => install(b, { alpha: ALPHA }, { alpha: entry('skills/alpha', { commit: sha }) }), true],
    ['other skills only', (b) => install(b, { unrelated: { 'SKILL.md': 'x' } }, { unrelated: entry('x') }), true],
    ['an empty folder, no lock file', async (b) => { await mkdir(b.skillsDir, { recursive: true }); }, true],
    ['folder only', (b) => install(b, { alpha: ALPHA }, {}), false],
    ['lock entry only', (b) => install(b, {}, { beta: entry('skills/beta') }), false],
    ['inherited lock entry', async (b) => { await install(b, { alpha: ALPHA }, {}); await writeFile(join(b.skillsDir, '..', '.skill-lock.json'), '{"skills":{"__proto__":{"alpha":{}}}}'); }, false],
    ['other origin', (b) => install(b, { beta: BETA }, { beta: entry('skills/beta', { sourceUrl: 'https://example.test/skills' }) }), false],
    ['other SKILL.md path', (b) => install(b, { beta: BETA }, { beta: entry('skills/beta', { skillPath: 'skills/beta' }) }), false],
    ['other commit', (b) => install(b, { beta: BETA }, { beta: entry('skills/beta', { commit: 'e'.repeat(40) }) }), false],
    ['commit not a string', (b) => install(b, { beta: BETA }, { beta: entry('skills/beta', { commit: 1 }) }), false],
    ['no sourceUrl', (b) => install(b, { beta: BETA }, { beta: { skillPath: 'skills/beta/SKILL.md' } }), false],
    ['entry not an object', (b) => install(b, { beta: BETA }, { beta: 'x' }), false],
    ['an unrelated entry malformed, no pinned skill installed', (b) => install(b, {}, { unrelated: 1, other: { sourceUrl: ORIGIN } }), false],
    ['extra file', (b) => install(b, { beta: { ...BETA, 'extra.txt': 'x' } }, { beta: entry('skills/beta') }), false],
    ['missing file', (b) => install(b, { alpha: { 'SKILL.md': '# alpha\n', 'run.sh': { exec: '#!/bin/sh\necho alpha\n' } } }, { alpha: entry('skills/alpha') }), false],
    ['other bytes', (b) => install(b, { beta: { 'SKILL.md': '# beta!\n' } }, { beta: entry('skills/beta') }), false],
    ['lost executable bit', (b) => install(b, { alpha: { ...ALPHA, 'run.sh': '#!/bin/sh\necho alpha\n' } }, { alpha: entry('skills/alpha') }), false],
    ['gained executable bit', (b) => install(b, { beta: { 'SKILL.md': { exec: '# beta\n' } } }, { beta: entry('skills/beta') }), false],
    ['a link in a skill', async (b) => {
      await install(b, { beta: {} }, { beta: entry('skills/beta') });
      await writeFile(join(b.base, 'real.md'), '# beta\n');
      await symlink(join(b.base, 'real.md'), join(b.skillsDir, 'beta', 'SKILL.md'));
    }, false],
    ['a skill folder that is a link', async (b) => {
      await install(b, {}, { beta: entry('skills/beta') });
      await mkdir(join(b.base, 'beta'));
      await writeFile(join(b.base, 'beta', 'SKILL.md'), '# beta\n');
      await symlink(join(b.base, 'beta'), join(b.skillsDir, 'beta'));
    }, false],
    ['a FIFO in a skill', async (b) => {
      await install(b, { beta: BETA }, { beta: entry('skills/beta') });
      assert.equal(spawnSync('mkfifo', [join(b.skillsDir, 'beta', 'pipe')]).status, 0);
    }, false],
    ['lock not JSON', async (b) => { await install(b, {}, {}); await writeFile(join(b.skillsDir, '..', '.skill-lock.json'), '{'); }, false],
    ['lock skills an array', async (b) => { await install(b, {}, {}); await writeFile(join(b.skillsDir, '..', '.skill-lock.json'), '{"skills":[]}'); }, false],
    ['lock without skills', async (b) => { await install(b, {}, {}); await writeFile(join(b.skillsDir, '..', '.skill-lock.json'), '{"version":3}'); }, false],
    ['lock a link', async (b) => {
      await install(b, {}, {});
      await writeFile(join(b.base, 'lock.json'), '{"skills":{}}');
      await rm(join(b.skillsDir, '..', '.skill-lock.json'));
      await symlink(join(b.base, 'lock.json'), join(b.skillsDir, '..', '.skill-lock.json'));
    }, false],
    ['skills folder a file', async (b) => { await mkdir(join(b.skillsDir, '..'), { recursive: true }); await writeFile(b.skillsDir, 'x'); }, false],
  ];
  for (const [name, setup, passes] of cases) {
    const b = await box();
    const sha = commit(await mirror(b), SKILLS);
    await setup(b, sha);
    const run = sf(b, ['register', await registration(b, [source(sha)])]);
    if (passes) {
      ok(run);
    } else {
      failed(run, 'Registration failed.');
    }
    assert.equal(run.status, passes ? 0 : 1, name);
  }
  // The root of a repository as a skill: its lock entry names SKILL.md alone.
  const b = await box();
  const path = await mirror(b);
  const sha = commit(path, { 'SKILL.md': '# root\n' });
  await install(b, { top: { 'SKILL.md': '# root\n' } }, { top: entry('x', { skillPath: 'SKILL.md' }) });
  ok(sf(b, ['register', await registration(b, [source(sha, { top: '.' })])]));
});

test('Git runs isolated: no global or XDG configuration, no system file, no replace objects, no attributes file', async () => {
  const b = await box();
  const path = await mirror(b);
  const a = commit(path, SKILLS);
  const changed = commit(path, { ...SKILLS, skills: { ...(SKILLS.skills as Spec), beta: { 'SKILL.md': '# beta 2\nline\n' } }, 'data.bin': Buffer.from([0, 1, 2, 0]) });
  const decoy = commit(path, { skills: { alpha: { 'SKILL.md': 'decoy' }, beta: { 'SKILL.md': 'decoy' } } });
  git(path, ['replace', a, decoy]);
  git(path, ['replace', changed, decoy]);
  const attributes = join(b.home, 'attributes');
  await writeFile(attributes, '* binary\n');
  const order = join(b.home, 'order');
  await writeFile(order, 'skills/*\n');
  const config = `[remote "origin"]\n\turl = https://evil.test/x\n[diff]\n\tnoprefix = true\n\tmnemonicPrefix = true\n\talgorithm = patience\n\trenames = copies\n\texternal = false\n`
    + `\tcontext = 0\n\torderFile = ${order}\n[color]\n\tui = always\n[core]\n\tattributesFile = ${attributes}\n\tbigFileThreshold = 1\n`;
  await writeFile(join(b.home, '.gitconfig'), config);
  await mkdir(join(b.home, '.config', 'git'), { recursive: true });
  await writeFile(join(b.home, '.config', 'git', 'config'), config);
  await writeFile(join(b.home, '.config', 'git', 'attributes'), '* -diff\n');
  ok(sf(b, ['register', await registration(b, [source(a)])]));
  assert.equal((await registry(b)).sources[0]!.content_sha256, await digestOf(b, 'demo', a, source(a).skills));
  const plan = sf(b, ['plan-bump', 'T-1', 'demo', changed]);
  ok(plan);
  const { patch_path: patchPath } = JSON.parse(plan.stdout) as { patch_path: string };
  assert.deepEqual(await readFile(patchPath), patchOf(path, a, changed));
  const text = (await readFile(patchPath)).toString('latin1');
  assert.ok(text.includes('diff --git a/skills/beta/SKILL.md b/skills/beta/SKILL.md\n'), 'a text hunk with the a/ and b/ prefixes');
  assert.ok(text.includes('-# beta\n+# beta 2\n+line\n'));
  assert.ok(text.includes('GIT binary patch\n'), 'a binary patch');
  assert.ok(!text.includes('\u001b['), 'no colour');
});

test('materialize prints the active pin and its sealed directories; a registry not at 0600 or an unknown source fails', async () => {
  const b = await box();
  const path = await mirror(b);
  const sha = commit(path, SKILLS);
  ok(sf(b, ['register', await registration(b, [source(sha)])]));
  const pin = (await registry(b)).sources[0]!;
  const run = sf(b, ['materialize', 'demo']);
  ok(run);
  const root = join(b.stateRoot, 'skill-sources', 'demo', sha, pin.content_sha256);
  assert.equal(run.stdout, `${JSON.stringify({ pin, directories: { alpha: join(root, 'alpha'), beta: join(root, 'beta') } })}\n`);
  assert.equal(await mode(join(root, 'alpha', 'run.sh')), 0o555);
  assert.equal(await mode(join(root, 'alpha', 'SKILL.md')), 0o444);
  assert.equal(sf(b, ['materialize', 'demo']).stdout, run.stdout);
  failed(sf(b, ['materialize', 'other']), 'Materialization failed.');
  await chmod(join(b.configRoot, 'skill-sources.json'), 0o644);
  failed(sf(b, ['materialize', 'demo']), 'Materialization failed.');
});

interface Bump {
  b: Box;
  path: string;
  a: string;
  next: string;
}

async function bumpable(): Promise<Bump> {
  const b = await box();
  const path = await mirror(b);
  const a = commit(path, SKILLS);
  const next = commit(path, { ...SKILLS, skills: { ...(SKILLS.skills as Spec), alpha: { ...ALPHA, 'SKILL.md': '# alpha 2\n' } }, 'image.bin': Buffer.from([0x89, 0, 0xff, 0]) });
  ok(sf(b, ['register', await registration(b, [source(a)])]));
  return { b, path, a, next };
}

function plan(bump: Bump, ticket = 'T-1'): { plan_sha256: string; patch_path: string } {
  const run = sf(bump.b, ['plan-bump', ticket, 'demo', bump.next]);
  ok(run);
  assert.equal(run.stdout.split('\n').length, 2, 'one JSON line');
  return JSON.parse(run.stdout) as { plan_sha256: string; patch_path: string };
}

test('plan-bump: the package with the exact patch, 0700 and 0600, identical on re-planning, the registry untouched; the active commit refused', async () => {
  const bump = await bumpable();
  const { b } = bump;
  failed(sf(b, ['plan-bump', 'T-1', 'demo', bump.a]), 'Bump planning failed.');
  failed(sf(b, ['plan-bump', 'T-1', 'nope', bump.next]), 'Bump planning failed.');
  const before = await registryBytes(b);
  const planned = plan(bump);
  const dir = join(b.stateRoot, 'skill-source-plans', 'T-1', planned.plan_sha256);
  assert.equal(planned.patch_path, join(dir, 'patch.diff'));
  assert.deepEqual((await readdir(dir)).sort(), ['patch.diff', 'plan.json']);
  assert.deepEqual([await mode(dir), await mode(join(dir, 'plan.json')), await mode(planned.patch_path)], [0o700, 0o600, 0o600]);
  const planBytes = await readFile(join(dir, 'plan.json'));
  assert.equal(sha256(planBytes), planned.plan_sha256);
  const patch = await readFile(planned.patch_path);
  assert.deepEqual(patch, patchOf(bump.path, bump.a, bump.next));
  const active = (await registry(b)).sources[0]!;
  assert.deepEqual(JSON.parse(planBytes.toString()), {
    schema_version: 1, ticket: 'T-1', registry_revision: 1, old_pin: active,
    new_pin: { ...active, commit: bump.next, content_sha256: await digestOf(b, 'demo', bump.next, source(bump.a).skills) }, patch_sha256: sha256(patch),
  });
  assert.deepEqual(plan(bump), planned);
  assert.deepEqual(await readdir(join(b.stateRoot, 'skill-source-plans', 'T-1')), [planned.plan_sha256]);
  const raced = await Promise.all(Array.from({ length: 3 }, () => sfAsync(b, ['plan-bump', 'T-9', 'demo', bump.next])));
  assert.deepEqual(raced.map((run) => [run.status, run.stderr]), [[0, ''], [0, ''], [0, '']]);
  assert.equal(new Set(raced.map((run) => run.stdout)).size, 1);
  assert.deepEqual(await readdir(join(b.stateRoot, 'skill-source-plans', 'T-9')), [(JSON.parse(raced[0]!.stdout) as { plan_sha256: string }).plan_sha256]);
  assert.deepEqual(await registryBytes(b), before);
  await assert.rejects(lstat(join(b.stateRoot, 'skill-sources', 'demo', bump.next)), { code: 'ENOENT' });
});

test('apply-bump: activates the approved plan once, revision up, the prior bundle kept; a wrong ticket or hash is refused', async () => {
  const bump = await bumpable();
  const { b } = bump;
  ok(sf(b, ['materialize', 'demo']));
  const oldPin = (await registry(b)).sources[0]!;
  const planned = plan(bump);
  failed(sf(b, ['apply-bump', 'T-2', '--approve', planned.plan_sha256]), 'Bump approval failed.');
  failed(sf(b, ['apply-bump', 'T-1', '--approve', 'e'.repeat(64)]), 'Bump approval failed.');
  const before = await registryBytes(b);
  plan(bump, 'T-2');
  failed(sf(b, ['apply-bump', 'T-2', '--approve', planned.plan_sha256]), 'Bump approval failed.');
  assert.deepEqual(await registryBytes(b), before);
  const run = sf(b, ['apply-bump', 'T-1', '--approve', planned.plan_sha256]);
  ok(run);
  const after = await registry(b);
  assert.equal(after.revision, 2);
  assert.equal(after.sources[0]!.commit, bump.next);
  assert.equal(await mode(join(b.configRoot, 'skill-sources.json')), 0o600);
  assert.equal(await readFile(join(b.stateRoot, 'skill-sources', 'demo', bump.a, oldPin.content_sha256, 'alpha', 'SKILL.md'), 'utf8'), '# alpha\n');
  assert.equal(await readFile(join(b.stateRoot, 'skill-sources', 'demo', bump.next, after.sources[0]!.content_sha256, 'alpha', 'SKILL.md'), 'utf8'), '# alpha 2\n');
  failed(sf(b, ['apply-bump', 'T-1', '--approve', planned.plan_sha256]), 'Bump approval failed.');
  assert.equal((await registry(b)).revision, 2);
});

test('apply-bump refuses a tampered package (bytes, modes, extra files, a link) and re-planning refuses a corrupt one', async () => {
  const tampers: [string, (dir: string) => Promise<void>][] = [
    ['patch bytes', (dir) => writeFile(join(dir, 'patch.diff'), 'changed')],
    ['plan bytes', async (dir) => writeFile(join(dir, 'plan.json'), (await readFile(join(dir, 'plan.json'), 'utf8')).replace('"T-1"', '"T-1" ' ))],
    ['patch mode', (dir) => chmod(join(dir, 'patch.diff'), 0o644)],
    ['folder mode', (dir) => chmod(dir, 0o755)],
    ['extra file', (dir) => writeFile(join(dir, 'extra'), 'x', { mode: 0o600 })],
    ['patch a link', async (dir) => {
      await writeFile(join(dir, '..', 'copy.diff'), await readFile(join(dir, 'patch.diff')), { mode: 0o600 });
      await rm(join(dir, 'patch.diff'));
      await symlink(join(dir, '..', 'copy.diff'), join(dir, 'patch.diff'));
    }],
  ];
  for (const [name, tamper] of tampers) {
    const bump = await bumpable();
    const planned = plan(bump);
    await tamper(join(bump.b.stateRoot, 'skill-source-plans', 'T-1', planned.plan_sha256));
    const before = await registryBytes(bump.b);
    failed(sf(bump.b, ['apply-bump', 'T-1', '--approve', planned.plan_sha256]), 'Bump approval failed.');
    failed(sf(bump.b, ['plan-bump', 'T-1', 'demo', bump.next]), 'Bump planning failed.');
    assert.deepEqual(await registryBytes(bump.b), before, name);
  }
  const bump = await bumpable();
  const planned = plan(bump);
  const plans = join(bump.b.stateRoot, 'skill-source-plans');
  await rm(plans, { recursive: true });
  await mkdir(join(bump.b.base, 'elsewhere', 'T-1'), { recursive: true });
  await symlink(join(bump.b.base, 'elsewhere'), plans);
  failed(sf(bump.b, ['apply-bump', 'T-1', '--approve', planned.plan_sha256]), 'Bump approval failed.');
});

test('apply-bump refuses a stale plan, lets one of concurrent applies win, and keeps the registry on a failed publication until a retry', async () => {
  const stale = await bumpable();
  const stalePlan = plan(stale);
  const other = await mirror(stale.b, 'other', 'https://example.test/other');
  ok(sf(stale.b, ['register', await registration(stale.b, [source(commit(other, { 'SKILL.md': 'x' }), { gamma: '.' }, 'other', 'https://example.test/other')])]));
  failed(sf(stale.b, ['apply-bump', 'T-1', '--approve', stalePlan.plan_sha256]), 'Bump approval failed.');
  assert.equal((await registry(stale.b)).revision, 2);

  const race = await bumpable();
  const racePlan = plan(race);
  const runs = await Promise.all(Array.from({ length: 3 }, () => sfAsync(race.b, ['apply-bump', 'T-1', '--approve', racePlan.plan_sha256])));
  assert.deepEqual(runs.map((run) => run.status).sort(), [0, 1, 1]);
  for (const run of runs.filter((each) => each.status === 1)) {
    assert.equal(run.stderr, 'sf: skill-sources: Bump approval failed.\n');
  }
  assert.equal((await registry(race.b)).revision, 2);
  assert.equal((await registry(race.b)).sources[0]!.commit, race.next);

  const retry = await bumpable();
  const retryPlan = plan(retry);
  ok(sf(retry.b, ['materialize', 'demo']));
  const sourceDir = join(retry.b.stateRoot, 'skill-sources', 'demo');
  await chmod(sourceDir, 0o500);
  const before = await registryBytes(retry.b);
  failed(sf(retry.b, ['apply-bump', 'T-1', '--approve', retryPlan.plan_sha256]), 'Bump approval failed.');
  assert.deepEqual(await registryBytes(retry.b), before);
  await chmod(sourceDir, 0o700);
  ok(sf(retry.b, ['apply-bump', 'T-1', '--approve', retryPlan.plan_sha256]));
  assert.equal((await registry(retry.b)).sources[0]!.commit, retry.next);
  assert.equal((await readdir(sourceDir)).length, 2, 'both bundles');
});

// One skill folder `s` whose recursive listing is exactly bytes long (SHA-1: each entry is 54
// bytes and its name), every file the empty blob.
function listingOf(path: string, bytes: number): string {
  const empty = git(path, ['hash-object', '-w', '--stdin'], '');
  const line = (name: string): string => `100644 blob ${empty}\t${name}\n`;
  let rest = bytes - (54 + 'SKILL.md'.length);
  const names: string[] = ['SKILL.md'];
  for (let index = 0; rest > 0; index += 1) {
    const length = rest - 54 < 254 + 54 ? rest - 54 : 200;
    names.push(`${String(index).padStart(6, '0')}${'x'.repeat(length - 6)}`);
    rest -= 54 + length;
  }
  assert.equal(rest, 0);
  const tree = git(path, ['mktree'], names.map(line).join(''));
  return commit(path, git(path, ['mktree'], `040000 tree ${tree}\ts\n`));
}

test('the limits: a blob, a tree listing, a bundle and a patch at their limit pass, one byte over fails with its diagnostic', async () => {
  const cases: [string, (path: string, over: number) => string, string][] = [
    ['blob', (path, over) => commit(path, { s: { 'SKILL.md': 'x', big: Buffer.alloc(MiB + over, 0x61) } }), 'blob exceeds 1048576 bytes.'],
    ['tree listing', (path, over) => listingOf(path, MiB + over), 'tree listing exceeds 1048576 bytes.'],
    ['bundle', (path, over) => {
      const big = Buffer.alloc(MiB, 0x61);
      const files: Spec = { 'SKILL.md': 'x', filler: Buffer.alloc(MiB - 1 + over, 0x62) };
      for (let index = 0; index < 15; index += 1) {
        files[`big${index}`] = big;
      }
      return commit(path, { s: files });
    }, 'bundle exceeds 16777216 bytes.'],
  ];
  for (const [kind, make, diagnostic] of cases) {
    for (const over of [0, 1]) {
      const b = await box();
      const path = await mirror(b);
      const run = sf(b, ['register', await registration(b, [source(make(path, over), { s: 's' })])]);
      if (over === 0) {
        ok(run);
      } else {
        failed(run, diagnostic);
      }
      assert.equal(run.status, over, `${kind} +${over}`);
    }
  }
  // The patch: a new file outside the skill, sized so the patch is exactly the limit.
  const b = await box();
  const path = await mirror(b);
  const base: Spec = { s: { 'SKILL.md': 'x' } };
  const a = commit(path, base);
  ok(sf(b, ['register', await registration(b, [source(a, { s: 's' })])]));
  const overhead = patchOf(path, a, commit(path, { ...base, pad: 'y' })).length - 1;
  for (const over of [0, 1]) {
    const next = commit(path, { ...base, pad: 'y'.repeat(MiB - overhead + over) });
    assert.equal(patchOf(path, a, next).length, MiB + over);
    const run = sf(b, ['plan-bump', `P-${over}`, 'demo', next]);
    if (over === 0) {
      ok(run);
    } else {
      failed(run, 'patch exceeds 1048576 bytes.');
    }
  }
});
