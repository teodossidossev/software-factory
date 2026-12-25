// The agents' skills (src/skills.ts): the user's installed ones, copied verbatim into a snapshot
// under the state directory when the lock file's hashes change, never edited, swapped whole.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { skillsMethod } from '../src/last-review.js';
import { saveRegistry } from '../src/registry.js';
import { rolesOf } from '../src/skill-roles.js';
import {
  implementerSkills, jobSkills, lastReviewSkills, MAX_SKILL_BLOCKS_BYTES, MAX_SKILL_TEXT_BYTES, recordSkills, setRoleSkills, skillBlocks, skillMembers, type SkillsEvent, skillsForClients, skillsLines, skillsSnapshot,
  skillsSource, skillsText, skillsView, skillText, stepLists, switchSkill, syncSkills, turnSkills, turnStep,
} from '../src/skills.js';

// A job's lists of its steps, and the skills they name together: what its snapshot holds. The roles'
// defaults are what an event from before the lists stands for.
const STEPS = { implement: ['implement', 'tdd', 'code-review', 'grilling'], claude_review: ['code-review'], codex_gate: ['code-review'], simplify: ['grilling', 'prototype'] };
const AGENT_SKILLS = ['implement', 'tdd', 'code-review', 'grilling', 'prototype'];
const DEFAULT_ROLES = rolesOf(undefined);
const NO_ROLES = { implementer: [], claude_review: [], codex_gate: [], task_check: [], planner: [] };

// A fake installation: <root>/agents/skills/<name>/ and <root>/agents/.skill-lock.json, every
// listed skill at hash <name>-1 with a SKILL.md and a nested file; the state directory <root>/state.
async function fixture(name: string): Promise<{ root: string; source: string; state: string; env: NodeJS.ProcessEnv; lock: (hashes: Record<string, string>) => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), `sf-skills-${name}-`));
  const source = join(root, 'agents', 'skills');
  for (const skill of AGENT_SKILLS) {
    await mkdir(join(source, skill, 'docs'), { recursive: true });
    await writeFile(join(source, skill, 'SKILL.md'), `---\nname: ${skill}\n---\nThe ${skill} method.\n`);
    await writeFile(join(source, skill, 'docs', 'more.md'), Buffer.from([0, 1, 2, 255, 10]));
  }
  const lock = (hashes: Record<string, string>) => writeFile(join(root, 'agents', '.skill-lock.json'), JSON.stringify({ version: 3, skills: Object.fromEntries(Object.entries(hashes).map(([skill, hash]) => [skill, { skillFolderHash: hash, source: 'x' }])) }));
  await lock(Object.fromEntries(AGENT_SKILLS.map((skill) => [skill, `${skill}-1`])));
  // SF_CONFIG_DIR: the coordinator's column reads a registry, this temp one (none: no coordinator workspace).
  return { root, source, state: join(root, 'state'), env: { HOME: join(root, 'home'), SF_SKILLS_DIR: source, SF_CONFIG_DIR: join(root, 'config') }, lock };
}

const snapshotFile = (state: string, ...path: string[]): Promise<string> => readFile(join(skillsSnapshot(state), ...path), 'utf8');
const versionsOf = async (state: string): Promise<unknown> => JSON.parse(await snapshotFile(state, 'versions.json'));
const allAt = (n: number): Record<string, string> => Object.fromEntries(AGENT_SKILLS.map((skill) => [skill, `${skill}-${n}`]));
// A sync's versions and missing skills, without the folder it also returns.
async function synced(state: string, env: NodeJS.ProcessEnv, steps: Record<string, string[]> = STEPS): Promise<{ versions: Record<string, string>; missing: string[] }> {
  const { versions, missing } = await syncSkills(state, env, steps);
  return { versions, missing };
}

test('the source: ~/.agents/skills and ~/.agents/.skill-lock.json; SF_SKILLS_DIR overrides the folder, the lock file next to it', () => {
  assert.deepEqual(skillsSource({ HOME: '/h' }), { dir: '/h/.agents/skills', lock: '/h/.agents/.skill-lock.json' });
  assert.deepEqual(skillsSource({ HOME: '/h', SF_SKILLS_DIR: '/srv/mine/skills' }), { dir: '/srv/mine/skills', lock: '/srv/mine/.skill-lock.json' });
  assert.equal(skillsSnapshot('/state'), '/state/skills');
});

test('the first sync copies every listed skill byte for byte, with versions.json, behind the skills link', async () => {
  const { source, state, env } = await fixture('first');
  await mkdir(join(source, 'other'));
  assert.deepEqual(await synced(state, env), { versions: allAt(1), missing: [] });
  assert.ok((await lstat(skillsSnapshot(state))).isSymbolicLink());
  assert.match(await readlink(skillsSnapshot(state)), /^skills\.d\/[^/]+$/);
  assert.deepEqual((await readdir(skillsSnapshot(state))).sort(), [...AGENT_SKILLS, 'versions.json'].sort());
  for (const skill of AGENT_SKILLS) {
    assert.deepEqual(await readFile(join(skillsSnapshot(state), skill, 'SKILL.md')), await readFile(join(source, skill, 'SKILL.md')));
    assert.deepEqual(await readFile(join(skillsSnapshot(state), skill, 'docs', 'more.md')), Buffer.from([0, 1, 2, 255, 10]));
  }
  assert.deepEqual(await versionsOf(state), allAt(1));
});

test('the same hashes copy nothing: the link and its folder stay, even with the source\'s files changed', async () => {
  const { source, state, env } = await fixture('same');
  await syncSkills(state, env, STEPS);
  const link = await readlink(skillsSnapshot(state));
  await writeFile(join(source, 'tdd', 'SKILL.md'), 'edited without a new hash\n');
  assert.deepEqual(await synced(state, env), { versions: allAt(1), missing: [] });
  assert.equal(await readlink(skillsSnapshot(state)), link);
  assert.deepEqual(await readdir(join(state, 'skills.d')), [link.slice('skills.d/'.length)]);
  assert.match(await snapshotFile(state, 'tdd', 'SKILL.md'), /The tdd method/);
});

test('one changed hash copies that skill only, whole: a file removed in the source is gone; the others are the previous copy, untouched; the old folder stays, however long it was current', async () => {
  const { source, state, env, lock } = await fixture('one');
  await syncSkills(state, env, STEPS);
  const before = await readlink(skillsSnapshot(state));
  // Current for weeks before the update: a session started on it may still bind it.
  const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  await utimes(join(state, before), old, old);
  await rm(join(source, 'tdd', 'docs'), { recursive: true });
  await writeFile(join(source, 'tdd', 'SKILL.md'), 'tdd v2\n');
  // A source change without a new hash is not taken.
  await writeFile(join(source, 'grilling', 'SKILL.md'), 'grilling edited\n');
  await lock({ ...allAt(1), tdd: 'tdd-2' });
  assert.deepEqual(await synced(state, env), { versions: { ...allAt(1), tdd: 'tdd-2' }, missing: [] });
  assert.notEqual(await readlink(skillsSnapshot(state)), before);
  assert.equal(await snapshotFile(state, 'tdd', 'SKILL.md'), 'tdd v2\n');
  assert.deepEqual(await readdir(join(skillsSnapshot(state), 'tdd')), ['SKILL.md']);
  assert.match(await snapshotFile(state, 'grilling', 'SKILL.md'), /The grilling method/);
  assert.deepEqual(await versionsOf(state), { ...allAt(1), tdd: 'tdd-2' });
  // The previous folder, which a running session may bind, is as it was.
  assert.match(await readFile(join(state, before, 'tdd', 'SKILL.md'), 'utf8'), /The tdd method/);
});

test('a missing source or lock file keeps the snapshot as it is and names every skill missing; none before: nothing is made', async () => {
  const { root, source, state, env } = await fixture('missing');
  const fresh = join(root, 'fresh');
  assert.deepEqual(await synced(fresh, { HOME: join(root, 'nobody') }), { versions: {}, missing: [...AGENT_SKILLS] });
  await assert.rejects(lstat(skillsSnapshot(fresh)), { code: 'ENOENT' });
  await syncSkills(state, env, STEPS);
  const link = await readlink(skillsSnapshot(state));
  await rm(join(root, 'agents', '.skill-lock.json'));
  assert.deepEqual(await synced(state, env), { versions: allAt(1), missing: [...AGENT_SKILLS] });
  await writeFile(join(root, 'agents', '.skill-lock.json'), 'not json');
  assert.deepEqual(await synced(state, env), { versions: allAt(1), missing: [...AGENT_SKILLS] });
  await rm(source, { recursive: true });
  assert.deepEqual(await synced(state, env), { versions: allAt(1), missing: [...AGENT_SKILLS] });
  assert.equal(await readlink(skillsSnapshot(state)), link);
  assert.match(await snapshotFile(state, 'implement', 'SKILL.md'), /The implement method/);
});

test('a skill missing from the lock or the source blocks only itself: the others update, it keeps its copy, or has none', async () => {
  const { root, source, env, lock } = await fixture('partial');
  const state = join(root, 'state');
  await lock({ implement: 'implement-1', tdd: 'tdd-1', 'code-review': 'code-review-1', prototype: 'prototype-1' });
  assert.deepEqual(await synced(state, env), { versions: { implement: 'implement-1', tdd: 'tdd-1', 'code-review': 'code-review-1', prototype: 'prototype-1' }, missing: ['grilling'] });
  await assert.rejects(stat(join(skillsSnapshot(state), 'grilling')), { code: 'ENOENT' });
  await lock(allAt(1));
  await syncSkills(state, env, STEPS);
  // implement gone from the source, though the lock lists a new hash; tdd gone from the lock; code-review updated.
  await rm(join(source, 'implement'), { recursive: true });
  await writeFile(join(source, 'code-review', 'SKILL.md'), 'review v2\n');
  await lock({ implement: 'implement-2', 'code-review': 'code-review-2', grilling: 'grilling-1', prototype: 'prototype-1' });
  assert.deepEqual(await synced(state, env), { versions: { ...allAt(1), 'code-review': 'code-review-2' }, missing: ['implement', 'tdd'] });
  // The next sync: implement's new hash with no folder in the source is still missing, and no new folder is built.
  const link = await readlink(skillsSnapshot(state));
  assert.deepEqual(await synced(state, env), { versions: { ...allAt(1), 'code-review': 'code-review-2' }, missing: ['implement', 'tdd'] });
  assert.equal(await readlink(skillsSnapshot(state)), link);
  assert.match(await snapshotFile(state, 'implement', 'SKILL.md'), /The implement method/);
  assert.match(await snapshotFile(state, 'tdd', 'SKILL.md'), /The tdd method/);
  assert.equal(await snapshotFile(state, 'code-review', 'SKILL.md'), 'review v2\n');
});

test('a skill whose source folder is gone while its lock hash is unchanged is missing: it keeps its copy and version, and no folder is built', async () => {
  const { source, state, env } = await fixture('gone-unchanged');
  await syncSkills(state, env, STEPS);
  const link = await readlink(skillsSnapshot(state));
  await rm(join(source, 'grilling'), { recursive: true });
  assert.deepEqual(await synced(state, env), { versions: allAt(1), missing: ['grilling'] });
  assert.equal(await readlink(skillsSnapshot(state)), link);
  assert.deepEqual(await readdir(join(state, 'skills.d')), [link.slice('skills.d/'.length)]);
  assert.match(await snapshotFile(state, 'grilling', 'SKILL.md'), /The grilling method/);
  const records: unknown[] = [];
  await recordSkills(state, async (record) => void records.push(record), { env, steps: STEPS });
  assert.deepEqual(records, [{ type: 'skills', versions: allAt(1), missing: ['grilling'], folder: link, steps: STEPS }]);
  assert.match(skillsText(records[0] as SkillsEvent), /; missing in the source: grilling \(kept the copy\); the workflow's own, by step: implement implement, tdd, code-review, grilling; claude_review code-review; codex_gate code-review; simplify grilling, prototype\.$/);
});

test('two syncs at once each build a complete folder; the link names one of them; a later one removes the folders a week old but the current one and the one it replaced', async () => {
  const { state, env, lock } = await fixture('race');
  const results = await Promise.all([syncSkills(state, env, STEPS), syncSkills(state, env, STEPS)]);
  assert.deepEqual(results.map(({ versions, missing }) => ({ versions, missing })), [{ versions: allAt(1), missing: [] }, { versions: allAt(1), missing: [] }]);
  const folders = await readdir(join(state, 'skills.d'));
  assert.ok(folders.length >= 1 && folders.length <= 2, folders.join());
  for (const folder of folders) {
    assert.deepEqual((await readdir(join(state, 'skills.d', folder))).sort(), [...AGENT_SKILLS, 'versions.json'].sort());
  }
  assert.ok(folders.includes((await readlink(skillsSnapshot(state))).slice('skills.d/'.length)));
  assert.deepEqual((await readdir(state)).sort(), ['skills', 'skills.d']);
  const old = new Date(Date.now() - 8 * 24 * 3600 * 1000);
  for (const folder of folders) {
    await utimes(join(state, 'skills.d', folder), old, old);
  }
  const replaced = (await readlink(skillsSnapshot(state))).slice('skills.d/'.length);
  await lock(allAt(2));
  await syncSkills(state, env, STEPS);
  const current = (await readlink(skillsSnapshot(state))).slice('skills.d/'.length);
  assert.deepEqual((await readdir(join(state, 'skills.d'))).sort(), [current, replaced].sort());
  // A week after it was replaced, the next swap removes it.
  await utimes(join(state, 'skills.d', replaced), old, old);
  await lock(allAt(3));
  await syncSkills(state, env, STEPS);
  assert.deepEqual((await readdir(join(state, 'skills.d'))).sort(), [current, (await readlink(skillsSnapshot(state))).slice('skills.d/'.length)].sort());
});

test('recordSkills syncs and appends one skills event: the versions, the missing skills when there are any, and the folder the link names', async () => {
  const { state, env, lock } = await fixture('record');
  const records: unknown[] = [];
  await recordSkills(state, async (record) => void records.push(record), { env, steps: STEPS });
  await lock(Object.fromEntries(Object.entries(allAt(1)).filter(([skill]) => skill !== 'grilling')));
  await recordSkills(join(state, 'other'), async (record) => void records.push(record), { env, steps: STEPS });
  assert.deepEqual(records, [
    { type: 'skills', versions: allAt(1), folder: await readlink(skillsSnapshot(state)), steps: STEPS },
    { type: 'skills', versions: { implement: 'implement-1', tdd: 'tdd-1', 'code-review': 'code-review-1', prototype: 'prototype-1' }, missing: ['grilling'], folder: await readlink(skillsSnapshot(join(state, 'other'))), steps: STEPS },
  ]);
  assert.match(String((records[0] as SkillsEvent).folder), /^skills\.d\/[\w-]+$/);
});

test('a job start with skills missing in the source writes one warning line naming the job, on stderr and in its runner.log, beside its one skills event; none when all are there', async () => {
  const { root, source, state, env } = await fixture('warn');
  const lines: string[] = [];
  const errorMock = mock.method(console, 'error', (line: unknown) => void lines.push(String(line)));
  const records: unknown[] = [];
  try {
    await recordSkills(state, async (record) => void records.push(record), { env, steps: STEPS, job:'app/W-1', log: join(root, 'runner.log') });
    assert.deepEqual(lines, []);
    // The lock file gone: every skill is missing, the snapshot keeps its copies.
    await rm(join(root, 'agents', '.skill-lock.json'));
    await recordSkills(state, async (record) => void records.push(record), { env, steps: STEPS, job:'app/W-2', log: join(root, 'runner.log') });
    // The source folder gone, on a fresh state directory: nothing to keep.
    await rm(source, { recursive: true });
    await recordSkills(join(root, 'fresh'), async (record) => void records.push(record), { env, steps: STEPS, job:'app/W-3' });
  } finally {
    errorMock.mock.restore();
  }
  assert.deepEqual(lines, [
    `warning: app/W-2: skills missing in ${source} or its lock file: implement, tdd, code-review, grilling, prototype; the snapshot keeps the copies it has`,
    `warning: app/W-3: skills missing in ${source} or its lock file: implement, tdd, code-review, grilling, prototype; the snapshot keeps the copies it has`,
  ]);
  // The job's runner.log: the line of W-2, the only start with that log and something missing.
  assert.equal(await readFile(join(root, 'runner.log'), 'utf8'), `${lines[0]}\n`);
  const folder = await readlink(skillsSnapshot(state));
  assert.deepEqual(records, [
    { type: 'skills', versions: allAt(1), folder, steps: STEPS },
    { type: 'skills', versions: allAt(1), missing: [...AGENT_SKILLS], folder, steps: STEPS },
    // No snapshot at all: no folder; the job binds the link, which is none.
    { type: 'skills', versions: {}, missing: [...AGENT_SKILLS], steps: STEPS },
  ]);
});

test('a sync that fails records the snapshot as it was and the failure, never a missing skill the source has', async () => {
  const { state, env } = await fixture('failed');
  // The state directory cannot hold skills.d: the first sync fails though the source and lock are whole.
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'skills.d'), 'not a folder');
  const records: Array<Record<string, unknown>> = [];
  await recordSkills(state, async (record) => void records.push(record), { env, steps: STEPS });
  assert.deepEqual(records.map((record) => Object.keys(record).sort()), [['error', 'steps', 'type', 'versions']]);
  assert.deepEqual([records[0]!.type, records[0]!.versions], ['skills', {}]);
  assert.match(String(records[0]!.error), /^(ENOTDIR|EEXIST)/);
});

test('a failed update records the versions the snapshot still holds, and the failure', { skip: process.getuid?.() === 0 ? 'root writes through a read-only folder' : false }, async () => {
  const { state, env, lock } = await fixture('failed-update');
  await syncSkills(state, env, STEPS);
  await lock({ ...allAt(1), tdd: 'tdd-2' });
  const mode = (await stat(join(state, 'skills.d'))).mode & 0o777;
  await chmod(join(state, 'skills.d'), 0o555);
  const records: Array<Record<string, unknown>> = [];
  try {
    await recordSkills(state, async (record) => void records.push(record), { env, steps: STEPS });
  } finally {
    await chmod(join(state, 'skills.d'), mode);
  }
  assert.deepEqual(records.map((record) => ({ ...record, error: typeof record.error })), [{ type: 'skills', versions: allAt(1), folder: await readlink(skillsSnapshot(state)), error: 'string', steps: STEPS }]);
  assert.match(String(records[0]!.error), /^EACCES/);
});

// Writes a job directory's events.jsonl as the job's start does: a state change, then the record.
async function jobEvents(state: string, workspace: string, name: string, record: unknown): Promise<string> {
  const dir = join(state, 'jobs', workspace, name);
  await mkdir(dir, { recursive: true });
  const events = join(dir, 'events.jsonl');
  const lines = [{ ts: 't', iteration: 0, state: { from: null, to: 'starting' } }, { ts: 't', iteration: 0, ...(record as object) }];
  await writeFile(events, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return events;
}

test('a job\'s wrapper binds the folder its skills event recorded: a later swap of the link leaves it; a job without one binds the link', async () => {
  const { state, env, lock } = await fixture('pinned');
  const records: SkillsEvent[] = [];
  await recordSkills(state, async (record) => void records.push(record), { env, steps: STEPS });
  const a = await readlink(skillsSnapshot(state));
  const events = await jobEvents(state, 'app', 'A-1', records[0]);
  // Job B's start: a new tdd swaps the link to folder B.
  await lock({ ...allAt(1), tdd: 'tdd-2' });
  await recordSkills(state, async (record) => void records.push(record), { env, steps: STEPS });
  assert.notEqual(records[1]!.folder, a);
  assert.equal(await readlink(skillsSnapshot(state)), records[1]!.folder);
  // A's next wrapper still binds A.
  assert.equal((await jobSkills(state, events)).folder, join(state, a));
  // A job started before the folder was recorded, a job without events, a recorded folder gone
  // or a path that is not a skills.d folder: the link.
  const unpinned = await jobEvents(state, 'app', 'O-1', { type: 'skills', versions: allAt(1) });
  assert.equal((await jobSkills(state, unpinned)).folder, skillsSnapshot(state));
  assert.equal((await jobSkills(state, join(state, 'jobs', 'app', 'none', 'events.jsonl'))).folder, skillsSnapshot(state));
  const gone = await jobEvents(state, 'app', 'G-1', { type: 'skills', versions: allAt(1), folder: 'skills.d/0-0-gone' });
  assert.equal((await jobSkills(state, gone)).folder, skillsSnapshot(state));
  const outside = await jobEvents(state, 'app', 'X-1', { type: 'skills', versions: allAt(1), folder: '../agents' });
  assert.equal((await jobSkills(state, outside)).folder, skillsSnapshot(state));
});

test('a job that found no copy at its start gets none later: with every listed skill missing, with a link whose folder is gone and after a failed first sync, a later job\'s copies stay the later job\'s; an earlier factory\'s job without a folder binds the link', async () => {
  const { root, state, env, lock } = await fixture('no-copy');
  const start = async (ticket: string, from: NodeJS.ProcessEnv): Promise<{ record: SkillsEvent; events: string }> => {
    const records: SkillsEvent[] = [];
    await recordSkills(state, async (record) => void records.push(record), { env: from, steps: STEPS });
    return { record: records[0]!, events: await jobEvents(state, 'app', ticket, records[0]) };
  };
  // The copies a job's launches find: the Implementer's folders and the two reviewers' blocks.
  const found = async (events: string): Promise<string[]> => {
    const { folder, roles } = await jobSkills(state, events);
    const bound = await Promise.all((await implementerSkills(state, events)).map((path) => stat(path).then(() => [path], () => [])));
    return [...bound.flat(), ...(await skillBlocks(folder, [...roles.claude_review, ...roles.codex_gate])).included];
  };
  const nobody = { ...env, SF_SKILLS_DIR: join(root, 'nobody', 'skills') };
  const none = await start('N-1', nobody);
  assert.deepEqual(none.record, { type: 'skills', versions: {}, missing: [...AGENT_SKILLS], steps: STEPS });
  // skills.d cannot be made: the first sync fails, and there is no snapshot to record.
  await writeFile(join(state, 'skills.d'), 'not a folder');
  const failed = await start('N-2', env);
  assert.deepEqual([typeof failed.record.error, failed.record.folder], ['string', undefined]);
  await rm(join(state, 'skills.d'));
  // The link's folder is gone: that job has no copy, and records no folder.
  await symlink(join('skills.d', '0-0-gone'), skillsSnapshot(state));
  const dangling = await start('N-3', nobody);
  assert.equal(dangling.record.folder, undefined);
  // The skills are installed, and a later job starts.
  const later = await start('N-4', env);
  assert.equal((await found(later.events)).length, STEPS.implement.length + 2);
  await lock({ ...allAt(1), tdd: 'tdd-2' });
  await start('N-5', env);
  for (const { events } of [none, failed, dangling]) {
    assert.deepEqual(await found(events), [], events);
  }
  // The launches that fail without a copy pass over what was not installed; a failed sync says nothing of that.
  const nothing = Object.fromEntries(Object.keys(STEPS).map((step) => [step, []]));
  assert.deepEqual(await Promise.all([none, dangling, failed].map(async ({ events }) => (await jobSkills(state, events)).steps)), [nothing, nothing, STEPS]);
  const older = await jobEvents(state, 'app', 'N-6', { type: 'skills', versions: {}, roles: DEFAULT_ROLES, steps: { fix: ['tdd'] } });
  assert.equal((await jobSkills(state, older)).folder, skillsSnapshot(state));
});

test('the 7-day cleanup never removes a folder a job not yet archived recorded; an archived job\'s goes', async () => {
  const { state, env, lock } = await fixture('pinned-cleanup');
  const folder = async (): Promise<string> => readlink(skillsSnapshot(state));
  await syncSkills(state, env, STEPS);
  const a = await folder();
  await jobEvents(state, 'app', 'L-1', { type: 'skills', versions: allAt(1), folder: a });
  await lock(allAt(2));
  await syncSkills(state, env, STEPS);
  const b = await folder();
  await jobEvents(state, 'app', 'D-1.20261101T000000Z', { type: 'skills', versions: allAt(2), folder: b });
  await lock(allAt(3));
  await syncSkills(state, env, STEPS);
  const c = await folder();
  const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  for (const name of [a, b, c]) {
    await utimes(join(state, name), old, old);
  }
  await lock(allAt(4));
  await syncSkills(state, env, STEPS);
  const d = await folder();
  // a: recorded by L-1, still current; b: recorded by an archived job only; c: just replaced.
  const names = (list: string[]): string[] => list.map((name) => name.slice('skills.d/'.length)).sort();
  assert.deepEqual((await readdir(join(state, 'skills.d'))).sort(), names([a, c, d]));
});

test('skillsText: each skill with its short hash, then the missing ones, kept or not available', () => {
  const versions = { implement: '4804b466ab26c9b9d8d42917547db133d1f20a9f', tdd: '667dbdd00c09d0e2189e082986e6a4d61a67c2a6' };
  assert.equal(skillsText({ versions }), 'Skills: implement 4804b46, tdd 667dbdd.');
  assert.equal(skillsText({ versions, missing: ['tdd', 'grilling'] }), 'Skills: implement 4804b46, tdd 667dbdd; missing in the source: tdd (kept the copy), grilling (not available).');
  assert.equal(skillsText({ versions: {}, missing: ['implement'] }), 'Skills: none; missing in the source: implement (not available).');
  // A failed sync: the snapshot's versions as they were, and why it failed.
  assert.equal(skillsText({ versions, error: 'EACCES: permission denied' }), 'Skills: implement 4804b46, tdd 667dbdd; the sync failed (EACCES: permission denied), the snapshot as it was.');
  // An earlier factory's event names each role's list.
  assert.equal(skillsText({ versions, roles: { ...NO_ROLES, implementer: ['tdd'] } }), 'Skills: implement 4804b46, tdd 667dbdd; by role: implementer tdd; claude_review none; codex_gate none; task_check none; planner none.');
  // The steps' lists, in the steps' order; an empty one has none, and a job whose workflow gives none has no part on them.
  assert.equal(skillsText({ versions, steps: {} }), 'Skills: implement 4804b46, tdd 667dbdd.');
  assert.equal(skillsText({ versions, steps: { codex_gate: [], fix: ['tdd', 'implement'] } }), 'Skills: implement 4804b46, tdd 667dbdd; the workflow\'s own, by step: fix tdd, implement; codex_gate none.');
  assert.equal(skillsText({ versions, steps: { last_review: ['tdd'], simplify: ['implement'] } }), 'Skills: implement 4804b46, tdd 667dbdd; the workflow\'s own, by step: simplify implement; last_review tdd.');
});

test('stepLists: the lists of Simplify and the last review as the workflow gives them; a last review with a list that is off has an empty one, and none without a list, on or off', () => {
  const lists = (simplify: object, lastReview: object) => stepLists({
    bindings: {},
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'simplify', executor: 'claude', action: 'simplify', ...simplify }, { id: 'inner', kind: 'sequential', children: [{ id: 'last_review', executor: 'claude', action: 'last_review', ...lastReview }] }] },
  });
  assert.deepEqual(lists({ skills: ['tdd'] }, { skills: ['grilling', 'tdd'] }), { simplify: ['tdd'], last_review: ['grilling', 'tdd'] });
  assert.deepEqual(lists({ skills: [], enabled: false }, { skills: ['tdd'], enabled: true }), { simplify: [], last_review: ['tdd'] });
  // Only the last review's list decides whether its step runs.
  assert.deepEqual(lists({ skills: ['tdd'], enabled: false }, { skills: ['tdd'], enabled: false }), { simplify: ['tdd'], last_review: [] });
  assert.deepEqual(lists({}, { skills: [] }), { last_review: [] });
  assert.deepEqual([lists({}, {}), lists({}, { enabled: false })], [{}, {}]);
});

test('lastReviewSkills: the recorded list from the job\'s copies, whatever the key; an empty one is no last review; without a list the key as given', async () => {
  const { state, env } = await fixture('last-review');
  const records: SkillsEvent[] = [];
  const answers = async (name: string, steps: Record<string, string[]>): Promise<unknown[]> => {
    await recordSkills(state, async (record) => void records.push(record), { env, steps });
    const events = await jobEvents(state, 'app', name, records.at(-1));
    return [await lastReviewSkills(state, events, undefined), await lastReviewSkills(state, events, '/skills/last')];
  };
  const listed = await answers('V-1', { last_review: ['grilling', 'tdd'] });
  const expected = { folder: join(state, records[0]!.folder!), skills: ['grilling', 'tdd'] };
  assert.deepEqual(listed, [expected, expected]);
  assert.deepEqual(await answers('V-2', { last_review: [] }), [undefined, undefined]);
  const byKey = [undefined, { key: '/skills/last' }];
  assert.deepEqual(await answers('V-3', { fix: ['tdd'] }), byKey);
  assert.deepEqual(await answers('V-4', {}), byKey);
  // An event from before any step's list was recorded, and a job without one.
  const older = await jobEvents(state, 'app', 'V-5', { type: 'skills', versions: allAt(1) });
  assert.deepEqual([await lastReviewSkills(state, older, undefined), await lastReviewSkills(state, older, '/skills/last')], byKey);
  assert.deepEqual(await lastReviewSkills(state, join(state, 'jobs', 'app', 'none', 'events.jsonl'), '/skills/last'), byKey[1]);
});

test('a skill missing at the start without a copy is passed over in the steps\' lists of the launches that need each copy; one that kept its copy, or whose copy is gone later, stays, and so does an earlier factory\'s', async () => {
  const { source, state, env, lock } = await fixture('passed-over');
  await syncSkills(state, env, { fix: ['grilling'] });
  // grilling leaves the lock file and keeps its copy; prototype was never installed; tdd has a folder without a SKILL.md, no installed skill either.
  await lock({ implement: 'implement-1', tdd: 'tdd-1', 'code-review': 'code-review-1' });
  await rm(join(source, 'tdd', 'SKILL.md'));
  const records: SkillsEvent[] = [];
  const steps = { simplify: ['prototype', 'grilling', 'implement'], last_review: ['tdd', 'prototype'], human_review: ['tdd', 'implement'] };
  await recordSkills(state, async (record) => void records.push(record), { env, steps });
  const [record] = records;
  assert.deepEqual([record!.steps, record!.missing, Object.keys(record!.versions)], [steps, ['prototype', 'grilling', 'tdd'], ['grilling', 'implement']]);
  const events = await jobEvents(state, 'app', 'O-1', record);
  const job = await jobSkills(state, events);
  assert.deepEqual(job.steps, { simplify: ['grilling', 'implement'], last_review: [], human_review: ['implement'] });
  // The last review is still there, without a skill, whatever the key.
  assert.deepEqual(await lastReviewSkills(state, events, '/skills/last'), { folder: job.folder, skills: [] });
  await rm(join(job.folder, 'implement'), { recursive: true });
  assert.deepEqual((await jobSkills(state, events)).steps, job.steps);
  const older = await jobEvents(state, 'app', 'O-2', { ...record!, roles: DEFAULT_ROLES });
  assert.deepEqual((await jobSkills(state, older)).steps, steps);
});

test('a skill whose name every object inherits (constructor) is one like any other: not installed, the record and the log name it as missing and the launches pass over it; installed, it is copied', async () => {
  const { root, source, state, env, lock } = await fixture('inherited');
  const steps = { last_review: ['constructor', 'tdd'], simplify: ['constructor'] };
  const records: SkillsEvent[] = [];
  const lines: string[] = [];
  const errorMock = mock.method(console, 'error', (line: unknown) => void lines.push(String(line)));
  try {
    await recordSkills(state, async (record) => void records.push(record), { env, steps, job: 'app/I-1' });
    // Without a lock file no skill is installed.
    await recordSkills(join(root, 'fresh'), async (record) => void records.push(record), { env: { ...env, SF_SKILLS_DIR: join(root, 'nobody', 'skills') }, steps });
  } finally {
    errorMock.mock.restore();
  }
  assert.deepEqual(records[0], { type: 'skills', versions: { tdd: 'tdd-1' }, missing: ['constructor'], folder: await readlink(skillsSnapshot(state)), steps });
  assert.deepEqual(records[1], { type: 'skills', versions: {}, missing: ['constructor', 'tdd'], steps });
  assert.equal(lines[0], `warning: app/I-1: skills missing in ${source} or its lock file: constructor; the snapshot keeps the copies it has`);
  assert.match(skillsText(records[0]!), /; missing in the source: constructor \(not available\);/);
  const { folder, steps: launched } = await jobSkills(state, await jobEvents(state, 'app', 'I-1', records[0]));
  assert.deepEqual(launched, { last_review: ['tdd'], simplify: [] });
  assert.match((await skillsMethod(folder, launched.last_review!)).text, /The tdd method/);
  await mkdir(join(source, 'constructor'));
  await writeFile(join(source, 'constructor', 'SKILL.md'), 'The constructor method.\n');
  await lock({ ...allAt(1), constructor: 'constructor-1' });
  assert.deepEqual(await synced(state, env, steps), { versions: { constructor: 'constructor-1', tdd: 'tdd-1' }, missing: [] });
  assert.equal(await snapshotFile(state, 'constructor', 'SKILL.md'), 'The constructor method.\n');
});

for (const hashed of [false, true]) {
  test(`an installed skill with a dangling link beside its SKILL.md, ${hashed ? 'with a hash' : 'without a hash'} in the lock file: recorded as missing and unreadable, it stays in every list, while one that is not installed is passed over`, async () => {
    const { root, source, state, env, lock } = await fixture(`unreadable-${hashed}`);
    const steps = { last_review: ['prototype', 'tdd', 'grilling'], fix: ['implement'] };
    await lock({ implement: 'implement-1', tdd: hashed ? 'tdd-1' : '', prototype: 'prototype-1' });
    // grilling is not in the lock file; prototype is, with a hash, and has no SKILL.md; tdd is installed.
    await rm(join(source, 'prototype', 'SKILL.md'));
    await symlink(join(root, 'nowhere.md'), join(source, 'tdd', 'docs', 'gone.md'));
    assert.ok((await skillMembers(env)).has('tdd'));
    const records: SkillsEvent[] = [];
    await recordSkills(state, async (record) => void records.push(record), { env, steps });
    const [record] = records;
    assert.deepEqual(record, { type: 'skills', versions: { implement: 'implement-1' }, missing: ['prototype', 'tdd', 'grilling'], unreadable: ['tdd'], folder: await readlink(skillsSnapshot(state)), steps });
    assert.equal(skillsText(record!), skillsText({ ...record!, unreadable: undefined } as never));
    const events = await jobEvents(state, 'app', 'U-1', record);
    const { folder, steps: launched } = await jobSkills(state, events);
    assert.deepEqual(launched, { last_review: ['tdd'], fix: ['implement'] });
    await assert.rejects(skillsMethod(folder, launched.last_review!), { message: 'the job has no copy of the skill tdd' });
    // An event without the field, as one written before it: every missing skill without a copy is passed over.
    const { unreadable: _, ...without } = record!;
    assert.deepEqual((await jobSkills(state, await jobEvents(state, 'app', 'U-2', without))).steps, { last_review: [], fix: ['implement'] });
    // With an earlier copy the skill keeps it, and with its link gone it is copied and no longer named.
    await rm(join(source, 'tdd', 'docs', 'gone.md'));
    assert.equal((await syncSkills(state, env, steps)).unreadable, undefined);
    await symlink(join(root, 'nowhere.md'), join(source, 'tdd', 'docs', 'gone.md'));
    await lock({ implement: 'implement-1', tdd: hashed ? 'tdd-2' : '' });
    await recordSkills(state, async (later) => void records.push(later), { env, steps });
    assert.deepEqual([records[1]!.unreadable, Object.hasOwn(records[1]!.versions, 'tdd')], [['tdd'], true]);
    assert.deepEqual((await jobSkills(state, await jobEvents(state, 'app', 'U-3', records[1]))).steps.last_review, ['tdd']);
  });
}

// Two more installed skills, extra and unused, each with a SKILL.md and its lock entry (source, updatedAt).
async function withMore(fixtureOf: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  const { root, source } = fixtureOf;
  for (const skill of ['extra', 'unused']) {
    await mkdir(join(source, skill), { recursive: true });
    await writeFile(join(source, skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: "The ${skill} skill"\n---\nThe ${skill} method.\n`);
  }
  const lock = JSON.parse(await readFile(join(root, 'agents', '.skill-lock.json'), 'utf8')) as { skills: Record<string, unknown> };
  for (const skill of ['extra', 'unused']) {
    lock.skills[skill] = { skillFolderHash: `${skill}-1`, source: `owner/${skill}`, updatedAt: '2026-11-10T08:00:00.000Z' };
  }
  await writeFile(join(root, 'agents', '.skill-lock.json'), JSON.stringify(lock));
}

test('the snapshot holds the skills of the lists alone, whatever an earlier skill-roles.json chose; without a list nothing is copied', async () => {
  const fixed = await fixture('lists-alone');
  await withMore(fixed);
  const { state, env } = fixed;
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'skill-roles.json'), JSON.stringify({ version: 1, roles: { implementer: ['unused'], planner: ['prototype'] } }));
  assert.deepEqual(await synced(state, env, {}), { versions: {}, missing: [] });
  await assert.rejects(lstat(skillsSnapshot(state)), { code: 'ENOENT' });
  assert.deepEqual(await synced(state, env, { fix: ['extra'], mr_text: [] }), { versions: { extra: 'extra-1' }, missing: [] });
  assert.deepEqual((await readdir(skillsSnapshot(state))).sort(), ['extra', 'versions.json']);
  // The next job's lists: the five are copied, extra is left out of the new folder.
  assert.deepEqual(await synced(state, env), { versions: allAt(1), missing: [] });
  assert.deepEqual((await readdir(skillsSnapshot(state))).sort(), [...AGENT_SKILLS, 'versions.json'].sort());
});

test('lists that only take skills out shrink the snapshot: a new folder holds the subset, its copies unchanged, and the link swaps to it', async () => {
  const { state, env } = await fixture('shrink');
  assert.deepEqual(await synced(state, env), { versions: allAt(1), missing: [] });
  const before = await readlink(skillsSnapshot(state));
  // Every remaining skill's hash is the snapshot's own: only the removal calls for a new folder.
  assert.deepEqual(await synced(state, env, { implement: ['tdd'] }), { versions: { tdd: 'tdd-1' }, missing: [] });
  assert.notEqual(await readlink(skillsSnapshot(state)), before);
  assert.deepEqual((await readdir(skillsSnapshot(state))).sort(), ['tdd', 'versions.json']);
  assert.deepEqual(await versionsOf(state), { tdd: 'tdd-1' });
  assert.match(await snapshotFile(state, 'tdd', 'SKILL.md'), /The tdd method/);
  // The old folder stays for a job that recorded it; a sync with the same skills builds nothing more.
  assert.ok((await readdir(join(state, 'skills.d'))).includes(before.slice('skills.d/'.length)));
  const after = await readlink(skillsSnapshot(state));
  await syncSkills(state, env, { fix: ['tdd'] });
  assert.equal(await readlink(skillsSnapshot(state)), after);
});

test('two jobs whose workflows give other lists: each job records the pair its own sync returned, and the first job\'s folder still holds every skill of its recorded lists', async () => {
  const fixed = await fixture('pair');
  await withMore(fixed);
  const { state, env } = fixed;
  const records: SkillsEvent[] = [];
  await recordSkills(state, async (record) => void records.push(record), { env, steps: STEPS });
  // The second job's lists: extra is new, and of the first one's only tdd is left.
  await recordSkills(state, async (record) => void records.push(record), { env, steps: { implement: ['tdd', 'extra'], codex_gate: [] } });
  const [first, second] = records;
  assert.deepEqual([first!.steps, second!.steps], [STEPS, { implement: ['tdd', 'extra'], codex_gate: [] }]);
  assert.notEqual(first!.folder, second!.folder);
  // Each recorded folder holds every skill its recorded lists name, with the versions recorded beside it.
  for (const record of [first!, second!]) {
    const held = await readdir(join(state, record.folder!));
    for (const name of Object.values(record.steps!).flat()) {
      assert.ok(held.includes(name), `${record.folder} lacks ${name}`);
    }
    assert.deepEqual(JSON.parse(await readFile(join(state, record.folder!, 'versions.json'), 'utf8')), record.versions);
  }
  // The first job binds its own folder, with its own lists, after the swaps.
  const events = await jobEvents(state, 'app', 'P-1', first);
  assert.deepEqual(await implementerSkills(state, events), STEPS.implement.map((name) => join(state, first!.folder!, name)));
});

test('an earlier factory\'s events read as before: with roles each step without a list has its role\'s, with neither roles nor steps the role\'s default; an earlier skill-roles.json changes nothing', async () => {
  const { state } = await fixture('older-events');
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'skill-roles.json'), JSON.stringify({ version: 1, roles: { implementer: ['grilling'], codex_gate: ['tdd'] } }));
  const names = async (events: string, step: 'implement' | 'fix' | 'mr_text'): Promise<string[]> => (await implementerSkills(state, events, step)).map((path) => path.split('/').at(-1)!);
  const roles = { ...DEFAULT_ROLES, implementer: ['tdd'], codex_gate: [] };
  const chosen = await jobEvents(state, 'app', 'R-1', { type: 'skills', versions: allAt(1), roles });
  assert.deepEqual((await jobSkills(state, chosen)).roles, roles);
  assert.deepEqual(await Promise.all((['implement', 'fix', 'mr_text'] as const).map((step) => names(chosen, step))), [['tdd'], ['tdd'], ['tdd']]);
  const both = await jobEvents(state, 'app', 'R-2', { type: 'skills', versions: allAt(1), roles, steps: { fix: ['implement'], codex_gate: ['code-review'] } });
  assert.deepEqual([await names(both, 'implement'), await names(both, 'fix'), (await jobSkills(state, both)).roles.codex_gate, (await jobSkills(state, both)).roles.claude_review], [['tdd'], ['implement'], ['code-review'], ['code-review']]);
  const neither = await jobEvents(state, 'app', 'O-1', { type: 'skills', versions: allAt(1) });
  assert.deepEqual((await jobSkills(state, neither)).roles, DEFAULT_ROLES);
  assert.deepEqual(await names(neither, 'fix'), DEFAULT_ROLES.implementer);
});

test('the steps\' lists: the snapshot holds their skills, the job\'s record has them, and each step gets its own; one with an empty list or without one has no skill', async () => {
  const fixed = await fixture('own-lists');
  await withMore(fixed);
  const { state, env } = fixed;
  const records: SkillsEvent[] = [];
  const steps = { implement: ['extra', 'tdd'], mr_text: [], claude_review: ['extra'] };
  await recordSkills(state, async (record) => void records.push(record), { env, steps });
  assert.deepEqual(records, [{ type: 'skills', versions: { extra: 'extra-1', tdd: 'tdd-1' }, folder: await readlink(skillsSnapshot(state)), steps }]);
  const events = await jobEvents(state, 'app', 'S-1', records[0]);
  const job = await jobSkills(state, events);
  assert.deepEqual((['implement', 'fix', 'mr_text'] as const).map((step) => turnSkills(job, step)), [['extra', 'tdd'], [], []]);
  assert.deepEqual([job.roles.claude_review, job.roles.codex_gate], [['extra'], []]);
  // A job whose workflow gives no list at all: steps is there, and empty, and no step has a skill.
  await recordSkills(join(state, 'none'), async (record) => void records.push(record), { env, steps: {} });
  assert.deepEqual(records.pop(), { type: 'skills', versions: {}, steps: {} });
  assert.deepEqual((await jobSkills(state, await jobEvents(state, 'app', 'S-3', { type: 'skills', versions: {}, steps: {} }))).roles, NO_ROLES);
  assert.deepEqual((await implementerSkills(state, events, 'implement')).map((path) => path.split('/').at(-1)), ['extra', 'tdd']);
  assert.deepEqual(await implementerSkills(state, events, 'mr_text'), []);
  // A turn belongs to Implement until the first Fix is applied, then to Fix; the MR text has a step of its own.
  const fixed1 = { last_applied_fix: { n: 1, visibility: 'full' } } as const;
  assert.deepEqual([turnStep({}), turnStep(fixed1), turnStep({}, true), turnStep(fixed1, true)], ['implement', 'fix', 'mr_text', 'mr_text']);
  // A list that no job's record can hold is read as no list.
  const odd = await jobSkills(state, await jobEvents(state, 'app', 'S-2', { ...records[0]!, steps: { fix: 'tdd', design_review: ['tdd'], implement: ['../x', 'tdd', 'tdd'] } } as never));
  assert.deepEqual([turnSkills(odd, 'fix'), turnSkills(odd, 'implement'), Object.hasOwn(odd.roles, 'design_review')], [[], ['tdd'], false]);
  // A list with a skill that is gone: the record names it missing, the others are there.
  await recordSkills(state, async (record) => void records.push(record), { env, steps: { fix: ['gone', 'unused'] } });
  assert.deepEqual([records[1]!.missing, records[1]!.versions.unused], [['gone'], 'unused-1']);
  assert.deepEqual([...(await skillMembers(env))].sort(), [...AGENT_SKILLS, 'extra', 'unused'].sort());
});

test('a skills event of any length is read whole: the lists and the folder of one far past the first 64 KiB stay the job\'s through a later sync and its cleanup', async () => {
  const fixed = await fixture('long-event');
  await withMore(fixed);
  const { state, env, lock } = fixed;
  // Names that are not installed make the event long: each is in its step's list and among the missing ones.
  const long = Array.from({ length: 4000 }, (_, index) => `skill-that-is-not-installed-anywhere-${index}`);
  const steps = { implement: ['extra'], fix: [...long, 'tdd'], codex_gate: [] };
  const records: SkillsEvent[] = [];
  await recordSkills(state, async (record) => void records.push(record), { env, steps });
  const events = await jobEvents(state, 'app', 'B-1', records[0]);
  assert.ok((await stat(events)).size > 256 * 1024);
  // The job goes on: later events follow, one that names other lists among them.
  await appendFile(events, `${JSON.stringify({ iteration: 1, text: 'later' })}\n${JSON.stringify({ type: 'skills', versions: {}, steps: { implement: ['tdd'] } })}\n`);
  const folder = join(state, records[0]!.folder!);
  // Later syncs replace the snapshot, the job's folder long past the age the cleanup removes.
  for (const n of [2, 3]) {
    await lock(allAt(n));
    await syncSkills(state, env, STEPS);
    await utimes(folder, new Date(0), new Date(0));
  }
  await lock(allAt(4));
  await syncSkills(state, env, STEPS);
  assert.notEqual(await realpath(skillsSnapshot(state)), await realpath(folder));
  const job = await jobSkills(state, events);
  assert.equal(job.folder, folder);
  assert.deepEqual([turnSkills(job, 'implement'), turnSkills(job, 'fix'), turnSkills(job, 'mr_text'), job.roles.codex_gate], [['extra'], steps.fix, [], []]);
  // An event cut before its end (a crash while it was written) records nothing: the link and the defaults, as without one.
  await writeFile(events, (await readFile(events, 'utf8')).slice(0, 200 * 1024));
  const cut = await jobSkills(state, events);
  assert.deepEqual([cut.folder, cut.roles], [skillsSnapshot(state), DEFAULT_ROLES]);
});

test('an installed skill\'s SKILL.md is a file: a pipe there is passed over without waiting for a writer, a link to a file is read', { timeout: 30_000 }, async () => {
  const fixed = await fixture('pipe');
  await withMore(fixed);
  const { root, source, env } = fixed;
  await rm(join(source, 'extra', 'SKILL.md'));
  execFileSync('mkfifo', [join(source, 'extra', 'SKILL.md')]);
  await rename(join(source, 'unused', 'SKILL.md'), join(root, 'elsewhere.md'));
  await symlink(join(root, 'elsewhere.md'), join(source, 'unused', 'SKILL.md'));
  await rm(join(source, 'grilling', 'SKILL.md'));
  await mkdir(join(source, 'grilling', 'SKILL.md'));
  assert.deepEqual([...(await skillMembers(env))], [...AGENT_SKILLS.filter((skill) => skill !== 'grilling'), 'unused'].sort());
});

test('a skill installed without a version (a local folder: no hash in the lock file) is copied by its files\' hash: the same files copy nothing again, a changed one copies it anew', async () => {
  const fixed = await fixture('local');
  const { root, source, state, env } = fixed;
  await mkdir(join(source, 'local', 'docs'), { recursive: true });
  await writeFile(join(source, 'local', 'SKILL.md'), '---\nname: local\n---\nOurs.\n');
  await writeFile(join(source, 'local', 'docs', 'more.md'), 'More.\n');
  const lock = JSON.parse(await readFile(join(root, 'agents', '.skill-lock.json'), 'utf8')) as { skills: Record<string, unknown> };
  lock.skills.local = { source: '/home/me/local', sourceType: 'local' };
  await writeFile(join(root, 'agents', '.skill-lock.json'), JSON.stringify(lock));
  const steps = { claude_review: ['local'] };
  const first = await syncSkills(state, env, steps);
  assert.match(first.versions.local!, /^[0-9a-f]{64}$/);
  assert.deepEqual(first.missing, []);
  assert.equal(await snapshotFile(state, 'local', 'docs', 'more.md'), 'More.\n');
  const folder = await readlink(skillsSnapshot(state));
  assert.deepEqual((await syncSkills(state, env, steps)).versions, first.versions);
  assert.equal(await readlink(skillsSnapshot(state)), folder);
  await writeFile(join(source, 'local', 'docs', 'more.md'), 'More of it.\n');
  const second = await syncSkills(state, env, steps);
  assert.notEqual(second.versions.local, first.versions.local);
  assert.equal(await snapshotFile(state, 'local', 'docs', 'more.md'), 'More of it.\n');
  // A folder that links to one it is in has no hash: the skill is missing, and its copy stays.
  await symlink('..', join(source, 'local', 'docs', 'up'));
  assert.deepEqual((await syncSkills(state, env, steps)).missing, ['local']);
  // So has one with a pipe in it, which is never read: the sync would wait for a writer.
  await rm(join(source, 'local', 'docs', 'up'));
  execFileSync('mkfifo', [join(source, 'local', 'docs', 'pipe')]);
  assert.deepEqual((await syncSkills(state, env, steps)).missing, ['local']);
  assert.equal(await snapshotFile(state, 'local', 'docs', 'more.md'), 'More of it.\n');
});

test('sf skills: the installed skills with source, updated and description; set and the PUT\'s list refuse every role but coordinator, and nothing is written', async () => {
  const fixed = await fixture('view');
  await withMore(fixed);
  const { state, env } = fixed;
  const view = await skillsView(state, env);
  assert.deepEqual(Object.keys(view).sort(), ['coordinator', 'skills']);
  assert.deepEqual(view.skills.map((skill) => skill.name), ['code-review', 'extra', 'grilling', 'implement', 'prototype', 'tdd', 'unused']);
  assert.deepEqual(view.skills.find((skill) => skill.name === 'extra'), { name: 'extra', source: 'owner/extra', updated: '2026-11-10T08:00:00.000Z', description: 'The extra skill' });
  const lines = skillsLines(view);
  assert.match(lines[0]!, /^skill +source +updated +description$/);
  assert.match(lines.find((line) => line.startsWith('extra'))!, /^extra +owner\/extra +2026-11-10 +The extra skill$/);
  // No updatedAt and no description: a dash, and nothing.
  assert.match(lines.find((line) => line.startsWith('code-review'))!, /^code-review +x +-$/);
  // No coordinator workspace: no column, one line saying why.
  assert.equal(lines.at(-1), 'coordinator: No coordinator workspace (SF_COORDINATOR_WORKSPACE): "software-factory" is not registered.');
  assert.equal(lines.length, view.skills.length + 2);
  const refused = { code: 'unknown_role', message: 'Only coordinator is switched here: an agent\'s skills are chosen in the workflow files (workflows/<workspace>.yaml, or workflows/_shared.yaml for all workspaces).' };
  for (const role of ['implementer', 'claude_review', 'codex_gate', 'task_check', 'planner', 'reviewer', '']) {
    await assert.rejects(switchSkill(state, role, 'tdd', true, env), refused, role);
    await assert.rejects(setRoleSkills(state, role, ['tdd'], env), refused, role);
  }
  await assert.rejects(stat(state), { code: 'ENOENT' });
});

test('sf skills: the coordinator\'s column (on, -, the override), its settings file; sf skills set coordinator changes that key only', async () => {
  const fixed = await fixture('coordinator');
  const { root, state, env } = fixed;
  await mkdir(state, { recursive: true });
  const repo = join(await realpath(root), 'repo');
  await mkdir(join(repo, '.claude'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  await saveRegistry({ workspaces: { 'software-factory': { read_checkout: repo } } }, env.SF_CONFIG_DIR);
  const settings = join(repo, '.claude', 'settings.local.json');
  await writeFile(settings, JSON.stringify({ env: { A: '1' }, skillOverrides: { grilling: 'name-only' } }));
  const lines = skillsLines(await skillsView(state, env));
  assert.match(lines[0]!, /^skill +source +updated +coordinator +description$/);
  assert.match(lines.find((line) => line.startsWith('grilling'))!, /^grilling +x +- +name-only$/);
  assert.match(lines.find((line) => line.startsWith('tdd'))!, /^tdd +x +- +on$/);
  assert.equal(lines.at(-1), `coordinator: Claude Code's skillOverrides in ${settings}; it applies to the next Claude Code session there (or after /skills).`);
  const view = await switchSkill(state, 'coordinator', 'tdd', false, env);
  assert.deepEqual(view.coordinator, { workspace: 'software-factory', checkout: repo, settings, skills: { 'code-review': 'on', grilling: 'name-only', implement: 'on', prototype: 'on', tdd: 'off' } });
  assert.match(skillsLines(view).find((line) => line.startsWith('tdd'))!, /^tdd +x +- +-$/);
  assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')), { env: { A: '1' }, skillOverrides: { grilling: 'name-only', tdd: 'off' } });
  // The list form (PUT): grilling stays name-only; tdd on again.
  assert.deepEqual(((await setRoleSkills(state, 'coordinator', ['tdd', 'implement', 'code-review', 'prototype'], env)).coordinator as { skills: unknown }).skills, { 'code-review': 'on', grilling: 'name-only', implement: 'on', prototype: 'on', tdd: 'on' });
  assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')), { env: { A: '1' }, skillOverrides: { grilling: 'name-only' } });
  await assert.rejects(switchSkill(state, 'coordinator', 'nope', true, env), { code: 'skill_not_installed' });
  // The dashboard's form: no absolute path.
  assert.deepEqual(skillsForClients(view).coordinator, { workspace: 'software-factory', skills: { 'code-review': 'on', grilling: 'name-only', implement: 'on', prototype: 'on', tdd: 'off' } });
});

test('a skill\'s SKILL.md for the API: an installed skill\'s text; a path, .. or a name not installed is refused before anything is read', async () => {
  const fixed = await fixture('text');
  await withMore(fixed);
  const { source, env } = fixed;
  assert.deepEqual(await skillText('extra', env), { name: 'extra', text: '---\nname: extra\ndescription: "The extra skill"\n---\nThe extra method.\n', truncated: false });
  for (const name of ['../agents', 'a/b', '..', '.', '', 'Extra', 'docs/../extra', 'missing']) {
    await assert.rejects(skillText(name, env), { code: 'skill_not_installed' }, name);
  }
  // A long file is cut at MAX_SKILL_TEXT_BYTES.
  await writeFile(join(source, 'unused', 'SKILL.md'), 'é'.repeat(MAX_SKILL_TEXT_BYTES));
  const long = await skillText('unused', env);
  assert.equal(long.truncated, true);
  assert.equal(Buffer.byteLength(long.text), MAX_SKILL_TEXT_BYTES);
});

test('skillBlocks: each skill\'s SKILL.md in a <skill> block, in order, at most the limit in all; one over it is named, not included, and the later ones are still tried', async () => {
  const { state, env } = await fixture('blocks');
  await syncSkills(state, env, STEPS);
  const folder = skillsSnapshot(state);
  const all = await skillBlocks(folder, ['tdd', 'grilling']);
  assert.equal(all.text, '<skill name="tdd">\n---\nname: tdd\n---\nThe tdd method.\n</skill>\n<skill name="grilling">\n---\nname: grilling\n---\nThe grilling method.\n</skill>');
  assert.equal(MAX_SKILL_BLOCKS_BYTES, 64 * 1024);
  const tdd = Buffer.byteLength('<skill name="tdd">\n---\nname: tdd\n---\nThe tdd method.\n</skill>') + 1;
  await writeFile(join(folder, 'implement', 'SKILL.md'), 'x'.repeat(200));
  const cut = await skillBlocks(folder, ['implement', 'tdd', 'none'], tdd + 50);
  assert.deepEqual([cut.included, cut.omitted], [['tdd'], ['implement', 'none']]);
  assert.ok(cut.text.startsWith('<skill name="tdd">'));
});
