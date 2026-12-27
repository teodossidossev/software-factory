// Unit tests for the workspace registry: strict parsing, persistence and checkout verification.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import {
  configDir, digestSettings, editedEntry, MAX_DIGEST_TIMES, MAX_LABEL_CHARS, explainSettings, isNotifyMode, loadRegistry, NOTIFY_MODES, parseRegistry, type RegistryReadMode, registryWarnings, resolveWorkspace, saveRegistry, setRegistryReadMode, setWorkspaceAutoPlanner, WORKSPACE_COLORS, workspaceApp, workspaceColor,
  workspaceDigest, workspaceIssueImport, workspaceNotify, workspaceNotifyMode,
} from '../src/registry.js';

let temp: string;
let repo: string;

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-registry-')));
  repo = join(temp, 'repo');
  await mkdir(join(repo, 'sub'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['init', '-q', '--bare', join(temp, 'bare.git')]);
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

const entry = { read_checkout: '/srv/app', work_checkout: '/srv/app-work' };

test('registryWarnings: sf serve\'s lines on the workspaces whose work_checkout is ignored and on those with a last_review_skill; none without either', () => {
  const plain = { read_checkout: '/srv/app', work_checkout: '/srv/app' };
  const skilled = { ...plain, last_review_skill: '/srv/skills/review' };
  const ignored = 'warning: the work_checkout of workspace(s) a, b is ignored: every job works in a worktree of the checkout.';
  const key = 'warning: the last_review_skill of workspace(s) c, d will go: name the installed skill in the workflow file instead (steps.last_review.skills); a list there wins over it.';
  assert.deepEqual(registryWarnings({ workspaces: {} }), []);
  assert.deepEqual(registryWarnings({ workspaces: { plain, bare: { read_checkout: '/srv/app' } } }), []);
  assert.deepEqual(registryWarnings({ workspaces: { a: entry, plain, b: entry } }), [ignored]);
  assert.deepEqual(registryWarnings({ workspaces: { c: skilled, plain, d: skilled } }), [key]);
  assert.deepEqual(registryWarnings({ workspaces: { c: skilled, a: entry, d: skilled, b: entry } }), [ignored, key]);
});

function invalid(text: string): void {
  assert.throws(() => parseRegistry(text), (error: unknown) => error instanceof FactoryError && error.code === 'registry_invalid', text);
}

test('parseRegistry accepts valid names and absolute paths', () => {
  const names = ['a', '7', 'software-factory', 'a1', `a${'b'.repeat(62)}c`];
  const registry = parseRegistry(JSON.stringify({ workspaces: Object.fromEntries(names.map((name) => [name, entry])) }));
  assert.deepEqual(Object.keys(registry.workspaces).sort(), [...names].sort());
  assert.deepEqual(parseRegistry('{"workspaces":{}}'), { workspaces: {} });
});

test('parseRegistry refuses invalid files instead of ignoring them', () => {
  for (const name of ['', '-a', 'a-', 'A', 'a_b', 'a.b', `a${'b'.repeat(63)}c`]) {
    invalid(JSON.stringify({ workspaces: { [name]: entry } }));
  }
  invalid('not json');
  invalid('[]');
  invalid('{}');
  invalid('{"workspaces":[]}');
  invalid(JSON.stringify({ workspaces: {}, extra: true }));
  invalid(JSON.stringify({ workspaces: { app: { ...entry, extra: 1 } } }));
  // work_checkout is optional since SF-019 (read and ignored).
  assert.deepEqual(parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app' } } })).workspaces.app, { read_checkout: '/srv/app' });
  invalid(JSON.stringify({ workspaces: { app: { ...entry, read_checkout: 'relative/path' } } }));
  invalid(JSON.stringify({ workspaces: { app: { ...entry, work_checkout: '' } } }));
  invalid(JSON.stringify({ workspaces: { app: { ...entry, work_checkout: 42 } } }));
});

test('parseRegistry (SF-083): a workspace may set handoff to checkout or off; any other value is refused', () => {
  for (const handoff of ['checkout', 'off'] as const) {
    assert.deepEqual(parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', handoff } } })).workspaces.app, { read_checkout: '/srv/app', handoff });
  }
  for (const handoff of ['', 'on', 'Off', 'true', null, true, 1]) {
    invalid(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', handoff } } }));
  }
  assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', handoff: 'on' } } })), /workspaces\.app\.handoff/);
});

test('parseRegistry (SF-122): a workspace may set guard to true or false; any other value is refused', () => {
  for (const guard of [true, false]) {
    assert.deepEqual(parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', guard } } })).workspaces.app, { read_checkout: '/srv/app', guard });
  }
  for (const guard of ['yes', 'true', 1, null]) {
    invalid(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', guard } } }));
  }
  assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', guard: 'yes' } } })), /workspaces\.app\.guard/);
});

test('resolveWorkspace and editedEntry (SF-122): guard: true only when the entry says true; the Edit keeps the key', async () => {
  const dir = join(temp, 'resolve-guard');
  await saveRegistry({ workspaces: { on: { read_checkout: repo, guard: true }, off: { read_checkout: repo, guard: false }, unset: { read_checkout: repo } } }, dir);
  assert.deepEqual(await resolveWorkspace('on', dir), { name: 'on', readCheckout: repo, workCheckout: repo, configRoot: dir, guard: true });
  assert.deepEqual(await resolveWorkspace('off', dir), { name: 'off', readCheckout: repo, workCheckout: repo, configRoot: dir });
  assert.deepEqual(await resolveWorkspace('unset', dir), { name: 'unset', readCheckout: repo, workCheckout: repo, configRoot: dir });
  const edit = { read_checkout: '/srv/b', description: '', app: '', handoff: 'default', color: 'auto', digest: { track: false, my_work: false } } as const;
  assert.deepEqual(editedEntry({ read_checkout: '/srv/a', guard: true }, edit), { read_checkout: '/srv/b', guard: true });
});

test('parseRegistry, resolveWorkspace and editedEntry (SF-349-1): test_merged true or false is kept, testMerged only when true; any other value is refused; the Edit keeps it', async () => {
  for (const merged of [true, false]) {
    assert.deepEqual(parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', test_merged: merged } } })).workspaces.app, { read_checkout: '/srv/app', test_merged: merged });
  }
  for (const merged of ['yes', 'true', 1, null]) {
    invalid(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', test_merged: merged } } }));
  }
  assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', test_merged: 'yes' } } })), /workspaces\.app\.test_merged/);
  const dir = join(temp, 'resolve-test-merged');
  await saveRegistry({ workspaces: { on: { read_checkout: repo, test_merged: true }, off: { read_checkout: repo, test_merged: false }, unset: { read_checkout: repo } } }, dir);
  assert.deepEqual(await resolveWorkspace('on', dir), { name: 'on', readCheckout: repo, workCheckout: repo, configRoot: dir, testMerged: true });
  assert.deepEqual(await resolveWorkspace('off', dir), { name: 'off', readCheckout: repo, workCheckout: repo, configRoot: dir });
  assert.deepEqual(await resolveWorkspace('unset', dir), { name: 'unset', readCheckout: repo, workCheckout: repo, configRoot: dir });
  const edit = { read_checkout: '/srv/b', description: '', app: '', handoff: 'default', color: 'auto', digest: { track: false, my_work: false } } as const;
  assert.deepEqual(editedEntry({ read_checkout: '/srv/a', test_merged: true }, edit), { read_checkout: '/srv/b', test_merged: true });
});

test('parseRegistry, saveRegistry and editedEntry: job_node_heap_mb is absent or a positive whole number of MB, the largest safe one included; zero, negative, fractional and non-numeric values are refused naming the key; the Edit keeps it', async () => {
  assert.deepEqual(parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app' } } })).workspaces.app, { read_checkout: '/srv/app' });
  for (const mb of [1, 4096, 100000, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', job_node_heap_mb: mb } } })).workspaces.app, { read_checkout: '/srv/app', job_node_heap_mb: mb });
  }
  for (const mb of [0, -1, -4096, 0.5, 4096.5, '4096', '', true, null, [4096], { mb: 4096 }]) {
    const text = JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', job_node_heap_mb: mb } } });
    assert.throws(() => parseRegistry(text), (error: unknown) => error instanceof FactoryError && error.code === 'registry_invalid' && /workspaces\.app\.job_node_heap_mb/.test(error.message), text);
  }
  // The runner mode leaves out unknown keys only: a wrong value of the known key is refused there too.
  assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', job_node_heap_mb: 0 } } }), { runner: () => assert.fail('logged') }), { code: 'registry_invalid' });
  const dir = join(temp, 'job-node-heap');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, job_node_heap_mb: 2048 } } }, dir);
  assert.equal((await loadRegistry(dir)).workspaces.app!.job_node_heap_mb, 2048);
  assert.deepEqual(await resolveWorkspace('app', dir), { name: 'app', readCheckout: repo, workCheckout: repo, configRoot: dir });
  const edit = { read_checkout: '/srv/b', description: '', app: '', handoff: 'default', color: 'auto', digest: { track: false, my_work: false } } as const;
  assert.deepEqual(editedEntry({ read_checkout: '/srv/a', job_node_heap_mb: 2048 }, edit), { read_checkout: '/srv/b', job_node_heap_mb: 2048 });
});

test('parseRegistry, resolveWorkspace and editedEntry (LR1-10): last_review_skill is an absolute path, a relative one or a non-string refused; lastReviewSkill when set; the Edit keeps it', async () => {
  assert.deepEqual(parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', last_review_skill: '/srv/skills/review' } } })).workspaces.app, { read_checkout: '/srv/app', last_review_skill: '/srv/skills/review' });
  for (const skill of ['skills/review', './review', '', true, 1, null]) {
    invalid(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', last_review_skill: skill } } }));
  }
  assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', last_review_skill: 'review' } } })), /workspaces\.app\.last_review_skill/);
  const dir = join(temp, 'resolve-last-review');
  await saveRegistry({ workspaces: { on: { read_checkout: repo, last_review_skill: '/srv/skills/review' }, unset: { read_checkout: repo } } }, dir);
  assert.deepEqual(await resolveWorkspace('on', dir), { name: 'on', readCheckout: repo, workCheckout: repo, configRoot: dir, lastReviewSkill: '/srv/skills/review' });
  assert.deepEqual(await resolveWorkspace('unset', dir), { name: 'unset', readCheckout: repo, workCheckout: repo, configRoot: dir });
  const edit = { read_checkout: '/srv/b', description: '', app: '', handoff: 'default', color: 'auto', digest: { track: false, my_work: false } } as const;
  assert.deepEqual(editedEntry({ read_checkout: '/srv/a', last_review_skill: '/srv/skills/review' }, edit), { read_checkout: '/srv/b', last_review_skill: '/srv/skills/review' });
});

test('parseRegistry, resolveWorkspace and editedEntry (SF-234): auto_queue is true or false, any other value refused; autoQueue only when true; the Edit keeps it', async () => {
  for (const autoQueue of [true, false]) {
    assert.deepEqual(parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', auto_queue: autoQueue } } })).workspaces.app, { read_checkout: '/srv/app', auto_queue: autoQueue });
  }
  for (const autoQueue of ['yes', 'true', 1, null]) {
    invalid(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', auto_queue: autoQueue } } }));
  }
  assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', auto_queue: 'yes' } } })), /workspaces\.app\.auto_queue/);
  const dir = join(temp, 'resolve-auto-queue');
  await saveRegistry({ workspaces: { on: { read_checkout: repo, auto_queue: true }, off: { read_checkout: repo, auto_queue: false } } }, dir);
  assert.deepEqual(await resolveWorkspace('on', dir), { name: 'on', readCheckout: repo, workCheckout: repo, configRoot: dir, autoQueue: true });
  assert.deepEqual(await resolveWorkspace('off', dir), { name: 'off', readCheckout: repo, workCheckout: repo, configRoot: dir });
  const edit = { read_checkout: '/srv/b', description: '', app: '', handoff: 'default', color: 'auto', digest: { track: false, my_work: false } } as const;
  assert.deepEqual(editedEntry({ read_checkout: '/srv/a', auto_queue: true }, edit), { read_checkout: '/srv/b', auto_queue: true });
});

test('parseRegistry, resolveWorkspace and editedEntry: plan_revision holds whole rounds 1 to 5 and an optional boolean force_majors (default false), nothing else; absent, no planRevision; the Edit keeps it', async () => {
  const parsed = (planRevision: unknown): unknown => parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', plan_revision: planRevision } } })).workspaces.app?.plan_revision;
  for (const rounds of [1, 2, 5]) {
    assert.deepEqual(parsed({ rounds }), { rounds });
    assert.deepEqual(parsed({ rounds, force_majors: true }), { rounds, force_majors: true });
    assert.deepEqual(parsed({ rounds, force_majors: false }), { rounds, force_majors: false });
  }
  for (const bad of [{}, { rounds: 0 }, { rounds: 6 }, { rounds: 1.5 }, { rounds: '2' }, { rounds: null }, { rounds: 2, force_majors: 'yes' }, { rounds: 2, force_majors: null }, { rounds: 2, extra: true }, true, null, 2]) {
    invalid(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', plan_revision: bad } } }));
  }
  assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', plan_revision: { rounds: 9 } } } })), /workspaces\.app\.plan_revision\.rounds/);
  const dir = join(temp, 'resolve-plan-revision');
  await saveRegistry({ workspaces: { on: { read_checkout: repo, plan_revision: { rounds: 2, force_majors: true } }, plain: { read_checkout: repo, plan_revision: { rounds: 3 } }, off: { read_checkout: repo } } }, dir);
  assert.deepEqual(await resolveWorkspace('on', dir), { name: 'on', readCheckout: repo, workCheckout: repo, configRoot: dir, planRevision: { rounds: 2, forceMajors: true } });
  assert.deepEqual(await resolveWorkspace('plain', dir), { name: 'plain', readCheckout: repo, workCheckout: repo, configRoot: dir, planRevision: { rounds: 3, forceMajors: false } });
  assert.deepEqual(await resolveWorkspace('off', dir), { name: 'off', readCheckout: repo, workCheckout: repo, configRoot: dir });
  const edit = { read_checkout: '/srv/b', description: '', app: '', handoff: 'default', color: 'auto', digest: { track: false, my_work: false } } as const;
  assert.deepEqual(editedEntry({ read_checkout: '/srv/a', plan_revision: { rounds: 2 } }, edit), { read_checkout: '/srv/b', plan_revision: { rounds: 2 } });
});

test('parseRegistry, resolveWorkspace and editedEntry (SF-301): auto_planner is true or false, any other value refused; autoPlanner only when true; the Edit keeps it', async () => {
  for (const autoPlanner of [true, false]) {
    assert.deepEqual(parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', auto_planner: autoPlanner } } })).workspaces.app, { read_checkout: '/srv/app', auto_planner: autoPlanner });
  }
  for (const autoPlanner of ['yes', 'true', 1, null]) {
    invalid(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', auto_planner: autoPlanner } } }));
  }
  assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', auto_planner: 'yes' } } })), /workspaces\.app\.auto_planner/);
  const dir = join(temp, 'resolve-auto-planner');
  await saveRegistry({ workspaces: { on: { read_checkout: repo, auto_planner: true }, off: { read_checkout: repo, auto_planner: false } } }, dir);
  assert.deepEqual(await resolveWorkspace('on', dir), { name: 'on', readCheckout: repo, workCheckout: repo, configRoot: dir, autoPlanner: true });
  assert.deepEqual(await resolveWorkspace('off', dir), { name: 'off', readCheckout: repo, workCheckout: repo, configRoot: dir });
  const edit = { read_checkout: '/srv/b', description: '', app: '', handoff: 'default', color: 'auto', digest: { track: false, my_work: false } } as const;
  assert.deepEqual(editedEntry({ read_checkout: '/srv/a', auto_planner: true }, edit), { read_checkout: '/srv/b', auto_planner: true });
});

test('parseRegistry and resolveWorkspace: product true or false; any other value is refused; the Edit keeps it', async () => {
  for (const product of [true, false]) {
    assert.deepEqual(parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', product } } })).workspaces.app, { read_checkout: '/srv/app', product });
  }
  for (const product of ['yes', 'true', 1, null, {}]) {
    invalid(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', product } } }));
  }
  assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', product: 'yes' } } })), /workspaces\.app\.product/);
  const dir = join(temp, 'resolve-product');
  await saveRegistry({ workspaces: { on: { read_checkout: repo, product: true }, off: { read_checkout: repo, product: false }, unset: { read_checkout: repo } } }, dir);
  assert.deepEqual(await resolveWorkspace('on', dir), { name: 'on', readCheckout: repo, workCheckout: repo, configRoot: dir, product: true });
  assert.deepEqual(await resolveWorkspace('off', dir), { name: 'off', readCheckout: repo, workCheckout: repo, configRoot: dir });
  assert.deepEqual(await resolveWorkspace('unset', dir), { name: 'unset', readCheckout: repo, workCheckout: repo, configRoot: dir });
  const edit = { read_checkout: '/srv/b', description: '', app: '', handoff: 'default', color: 'auto', digest: { track: false, my_work: false } } as const;
  assert.deepEqual(editedEntry({ read_checkout: '/srv/a', product: true }, edit), { read_checkout: '/srv/b', product: true });
  assert.deepEqual(editedEntry({ read_checkout: '/srv/a', product: false, guard: true }, edit), { read_checkout: '/srv/b', product: false, guard: true });
});

test('parseRegistry, workspaceIssueImport and editedEntry (SF-311): issue_import needs every field, each checked; the settings only when on; the Edit keeps it', () => {
  const issueImport = { on: true, prefixes: ['ABC', 'X_1'], site: 'example.atlassian.net', hook: '/home/you/.claude/hooks/atlassian-allowlist.py' };
  const withImport = (value: unknown): string => JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', issue_import: value } } });
  assert.deepEqual(parseRegistry(withImport(issueImport)).workspaces.app, { read_checkout: '/srv/app', issue_import: issueImport });
  const refused: unknown[] = [
    ...(['on', 'prefixes', 'site', 'hook'] as const).map((field) => Object.fromEntries(Object.entries(issueImport).filter(([name]) => name !== field))),
    { ...issueImport, extra: 1 },
    { ...issueImport, prefixes: [] },
    { ...issueImport, prefixes: Array.from({ length: 21 }, (_, index) => `P${index}`) },
    { ...issueImport, prefixes: ['abc'] },
    { ...issueImport, prefixes: ['A-B'] },
    { ...issueImport, prefixes: ['ABCDEFGHIJKLMNOPQRSTU'] },
    { ...issueImport, site: 'https://example.atlassian.net' },
    { ...issueImport, site: 'Example.atlassian.net' },
    { ...issueImport, site: 'localhost' },
    { ...issueImport, hook: 'hooks/atlassian-allowlist.py' },
  ];
  for (const value of refused) {
    invalid(withImport(value));
    assert.throws(() => parseRegistry(withImport(value)), /workspaces\.app\.issue_import/, JSON.stringify(value));
  }
  assert.equal(parseRegistry(withImport({ ...issueImport, prefixes: Array.from({ length: 20 }, (_, index) => `P${index}`) })).workspaces.app?.issue_import?.prefixes.length, 20);
  assert.deepEqual(workspaceIssueImport({ read_checkout: '/srv/app', issue_import: issueImport }), { prefixes: ['ABC', 'X_1'], site: 'example.atlassian.net', hook: '/home/you/.claude/hooks/atlassian-allowlist.py' });
  assert.equal(workspaceIssueImport({ read_checkout: '/srv/app', issue_import: { ...issueImport, on: false } }), undefined);
  assert.equal(workspaceIssueImport({ read_checkout: '/srv/app' }), undefined);
  const edit = { read_checkout: '/srv/b', description: '', app: '', handoff: 'default', color: 'auto', digest: { track: false, my_work: false } } as const;
  assert.deepEqual(editedEntry({ read_checkout: '/srv/a', issue_import: issueImport }, edit), { read_checkout: '/srv/b', issue_import: issueImport });
});

test('setWorkspaceAutoPlanner (SF-301): on writes auto_planner true, off removes the key and keeps the others, an unknown name is workspace_not_found', async () => {
  const dir = join(temp, 'set-auto-planner');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, notify: 'brief', auto_queue: true } } }, dir);
  await setWorkspaceAutoPlanner('app', true, dir);
  assert.deepEqual((await loadRegistry(dir)).workspaces.app, { read_checkout: repo, notify: 'brief', auto_queue: true, auto_planner: true });
  await setWorkspaceAutoPlanner('app', true, dir);
  assert.deepEqual((await loadRegistry(dir)).workspaces.app, { read_checkout: repo, notify: 'brief', auto_queue: true, auto_planner: true });
  await setWorkspaceAutoPlanner('app', false, dir);
  assert.deepEqual((await loadRegistry(dir)).workspaces.app, { read_checkout: repo, notify: 'brief', auto_queue: true });
  await assert.rejects(setWorkspaceAutoPlanner('absent', true, dir), (error: unknown) =>
    error instanceof FactoryError && error.code === 'workspace_not_found' && error.message === 'workspace "absent" is not registered.');
  assert.deepEqual(Object.keys((await loadRegistry(dir)).workspaces), ['app']);
});

test('parseRegistry, resolveWorkspace and editedEntry (SF-128): test_command is 1 to 2000 characters without NUL, exposed as testCommand; the Edit keeps it', async () => {
  for (const command of ['npm test', 'x', 'c'.repeat(2000), 'cd factory && npm test\nnpm run lint']) {
    assert.deepEqual(parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', test_command: command } } })).workspaces.app, { read_checkout: '/srv/app', test_command: command });
  }
  for (const command of ['', 'c'.repeat(2001), 'npm\0test', 1, true, null, ['npm', 'test']]) {
    invalid(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', test_command: command } } }));
  }
  assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', test_command: '' } } })), /workspaces\.app\.test_command/);
  const dir = join(temp, 'resolve-tests');
  await saveRegistry({ workspaces: { with: { read_checkout: repo, test_command: 'npm test' }, without: { read_checkout: repo } } }, dir);
  assert.deepEqual(await resolveWorkspace('with', dir), { name: 'with', readCheckout: repo, workCheckout: repo, configRoot: dir, testCommand: 'npm test' });
  assert.deepEqual(await resolveWorkspace('without', dir), { name: 'without', readCheckout: repo, workCheckout: repo, configRoot: dir });
  const edit = { read_checkout: '/srv/b', description: 'B', app: '', handoff: 'off', color: 'auto', digest: { track: false, my_work: false } } as const;
  assert.deepEqual(editedEntry({ read_checkout: '/srv/a', test_command: 'npm test' }, edit), { read_checkout: '/srv/b', handoff: 'off', description: 'B', test_command: 'npm test' });
});

test('parseRegistry, resolveWorkspace and editedEntry: e2e_command as test_command; e2e_ports 1 to 8 distinct integers from 1024 to 65535, only with e2e_command; exposed as e2eCommand and e2ePorts; the Edit keeps both', async () => {
  const entry = (extra: object): string => JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', ...extra } } });
  for (const command of ['npm run e2e', 'x', 'c'.repeat(2000), 'cd app && npm run e2e\nnpm run cy']) {
    assert.deepEqual(parseRegistry(entry({ e2e_command: command })).workspaces.app, { read_checkout: '/srv/app', e2e_command: command });
  }
  for (const command of ['', 'c'.repeat(2001), 'npm\0e2e', 1, true, null, ['npm', 'e2e']]) {
    invalid(entry({ e2e_command: command }));
  }
  assert.throws(() => parseRegistry(entry({ e2e_command: '' })), /workspaces\.app\.e2e_command/);
  for (const ports of [[1024], [65535], [8080, 4200], [1024, 1025, 1026, 1027, 1028, 1029, 1030, 1031]]) {
    assert.deepEqual(parseRegistry(entry({ e2e_command: 'e2e', e2e_ports: ports })).workspaces.app, { read_checkout: '/srv/app', e2e_command: 'e2e', e2e_ports: ports });
  }
  for (const ports of [[], [1023], [65536], [0], [8080.5], [8080, 8080], ['8080'], [1024, 1025, 1026, 1027, 1028, 1029, 1030, 1031, 1032], 8080, null]) {
    invalid(entry({ e2e_command: 'e2e', e2e_ports: ports }));
    assert.throws(() => parseRegistry(entry({ e2e_command: 'e2e', e2e_ports: ports })), /workspaces\.app\.e2e_ports/, JSON.stringify(ports));
  }
  assert.throws(() => parseRegistry(entry({ e2e_ports: [8080] })), (error: unknown) =>
    error instanceof FactoryError && error.code === 'registry_invalid' && error.message === 'workspaces.json is invalid: workspaces.app.e2e_ports: e2e_ports needs e2e_command.');
  assert.throws(() => parseRegistry(entry({ test_command: 'npm test', e2e_ports: [8080] })), /e2e_ports needs e2e_command/);
  const dir = join(temp, 'resolve-e2e');
  await saveRegistry({ workspaces: {
    ports: { read_checkout: repo, test_command: 'npm test', e2e_command: 'npm run e2e', e2e_ports: [8080, 4200] },
    bare: { read_checkout: repo, e2e_command: 'npm run e2e' },
    without: { read_checkout: repo },
  } }, dir);
  assert.deepEqual(await resolveWorkspace('ports', dir), { name: 'ports', readCheckout: repo, workCheckout: repo, configRoot: dir, testCommand: 'npm test', e2eCommand: 'npm run e2e', e2ePorts: [8080, 4200] });
  assert.deepEqual(await resolveWorkspace('bare', dir), { name: 'bare', readCheckout: repo, workCheckout: repo, configRoot: dir, e2eCommand: 'npm run e2e' });
  assert.deepEqual(await resolveWorkspace('without', dir), { name: 'without', readCheckout: repo, workCheckout: repo, configRoot: dir });
  const edit = { read_checkout: '/srv/b', description: 'B', app: '', handoff: 'off', color: 'auto', digest: { track: false, my_work: false } } as const;
  assert.deepEqual(editedEntry({ read_checkout: '/srv/a', e2e_command: 'npm run e2e', e2e_ports: [8080] }, edit), { read_checkout: '/srv/b', handoff: 'off', description: 'B', e2e_command: 'npm run e2e', e2e_ports: [8080] });
});

test('parseRegistry, workspaceNotify and editedEntry (SF-215): notify is full, brief or off, absent full; any other value is refused; the Edit keeps it', () => {
  for (const notify of ['full', 'brief', 'off'] as const) {
    const parsed = parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', notify } } })).workspaces.app!;
    assert.deepEqual(parsed, { read_checkout: '/srv/app', notify });
    assert.equal(workspaceNotify(parsed), notify);
  }
  assert.equal(workspaceNotify(parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app' } } })).workspaces.app!), 'full');
  assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', notify: 'quiet' } } })), /workspaces\.app\.notify/);
  assert.deepEqual(NOTIFY_MODES, ['full', 'brief', 'off']);
  assert.equal(isNotifyMode('brief'), true);
  assert.equal(isNotifyMode('quiet'), false);
  const edit = { read_checkout: '/srv/b', description: '', app: '', handoff: 'default', color: 'auto', digest: { track: false, my_work: false } } as const;
  assert.deepEqual(editedEntry({ read_checkout: '/srv/a', notify: 'off' }, edit), { read_checkout: '/srv/b', notify: 'off' });
});

test('workspaceNotifyMode (SF-215): read from the registry on each call; a workspace not registered, or a registry that cannot be read, is full', async () => {
  const dir = join(temp, 'notify-mode');
  await saveRegistry({ workspaces: { quiet: { read_checkout: '/srv/q', notify: 'off' }, plain: { read_checkout: '/srv/p' } } }, dir);
  assert.equal(await workspaceNotifyMode('quiet', dir), 'off');
  assert.equal(await workspaceNotifyMode('plain', dir), 'full');
  assert.equal(await workspaceNotifyMode('gone', dir), 'full');
  assert.equal(await workspaceNotifyMode('constructor', dir), 'full');
  await saveRegistry({ workspaces: { quiet: { read_checkout: '/srv/q', notify: 'brief' } } }, dir);
  assert.equal(await workspaceNotifyMode('quiet', dir), 'brief');
  await writeFile(join(dir, 'workspaces.json'), '{ not json');
  assert.equal(await workspaceNotifyMode('quiet', dir), 'full');
});

test('parseRegistry (SF-084): a workspace may set color to one of the palette names; anything else is refused', () => {
  assert.deepEqual([...WORKSPACE_COLORS], ['blue', 'teal', 'green', 'olive', 'orange', 'red', 'purple', 'grey']);
  for (const color of WORKSPACE_COLORS) {
    assert.deepEqual(parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', color } } })).workspaces.app, { read_checkout: '/srv/app', color });
  }
  for (const color of ['', 'Blue', 'gray', 'pink', '#2b6cb0', null, 1]) {
    invalid(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', color } } }));
  }
  assert.throws(() => parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', color: 'pink' } } })), /workspaces\.app\.color/);
});

test('parseRegistry and editedEntry (SF-280): label is one line of 1 to 24 characters after trimming; anything else is refused naming its key; the Edit keeps it', () => {
  assert.equal(MAX_LABEL_CHARS, 24);
  for (const [label, read] of [[' exp ', 'exp'], ['second', 'second'], ['x', 'x'], ['l'.repeat(24), 'l'.repeat(24)], [' front end ', 'front end']] as const) {
    assert.deepEqual(parseRegistry(JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', label } } })).workspaces.app, { read_checkout: '/srv/app', label: read });
  }
  for (const label of ['', '   ', 'l'.repeat(25), 'two\nlines', 'tab\there', 'del\u007f', 'second\n', '\tsecond', 'second\t', '\r\nsecond', null, 1]) {
    const text = JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', label } } });
    assert.throws(() => parseRegistry(text), (error: unknown) => error instanceof FactoryError && error.code === 'registry_invalid' && /workspaces\.app\.label/.test(error.message), text);
  }
  const edit = { read_checkout: '/srv/b', description: '', app: '', handoff: 'default', color: 'auto', digest: { track: false, my_work: false } } as const;
  assert.deepEqual(editedEntry({ read_checkout: '/srv/a', label: 'second' }, edit), { read_checkout: '/srv/b', label: 'second' });
});

test('parseRegistry (SF-103): description, app and digest per workspace, the top-level digest settings with defaults; unknown keys still refused', () => {
  const text = JSON.stringify({
    workspaces: { api: { read_checkout: '/srv/api', description: 'The shop backend.', app: 'shop', digest: { track: true, my_work: false } }, web: { read_checkout: '/srv/web' } },
    digest: { at: '07:15', weekdays_only: false, model: 'opus', language: 'Deutsch' },
  });
  const registry = parseRegistry(text);
  assert.deepEqual(registry.workspaces.api, { read_checkout: '/srv/api', description: 'The shop backend.', app: 'shop', digest: { track: true, my_work: false } });
  // A stored `at` (a file of before `times`) reads as one time.
  assert.deepEqual(digestSettings(registry), { times: ['07:15'], weekdays_only: false, model: 'opus', language: 'Deutsch' });
  assert.deepEqual(digestSettings(parseRegistry('{"workspaces":{}}')), { times: ['08:00'], weekdays_only: true, model: 'sonnet', language: 'English' });
  assert.deepEqual([workspaceApp('api', registry.workspaces.api!), workspaceApp('web', registry.workspaces.web!)], ['shop', 'web']);
  assert.deepEqual(workspaceDigest(registry.workspaces.web!), { track: false, my_work: false });
  for (const bad of [
    { workspaces: { app: { read_checkout: '/srv/app', digest: { track: true, follow: true } } } },
    { workspaces: { app: { read_checkout: '/srv/app', digest: { track: 'yes' } } } },
    { workspaces: { app: { read_checkout: '/srv/app', app: '' } } },
    { workspaces: { app: { read_checkout: '/srv/app', tags: [] } } },
    { workspaces: {}, digest: { at: '8:00' } },
    { workspaces: {}, digest: { at: '08:00', email: 'x' } },
    { workspaces: {}, extra: 1 },
  ]) {
    invalid(JSON.stringify(bad));
  }
});

test('parseRegistry and digestSettings: digest.times, 1 to 4 distinct HH:MM, read sorted; times wins over at; a bad list is refused', () => {
  const settings = (digest: unknown) => digestSettings(parseRegistry(JSON.stringify({ workspaces: {}, digest })));
  assert.deepEqual(settings({ times: ['10:45', '08:30'] }), { times: ['08:30', '10:45'], weekdays_only: true, model: 'sonnet', language: 'English' });
  assert.deepEqual(settings({ times: ['23:59', '00:00', '12:00', '06:15'] }).times, ['00:00', '06:15', '12:00', '23:59']);
  assert.deepEqual(settings({ times: ['09:00'], at: '07:00' }).times, ['09:00']);
  assert.deepEqual(Object.keys(settings({ at: '07:00', weekdays_only: false })).sort(), ['language', 'model', 'times', 'weekdays_only']);
  assert.equal(MAX_DIGEST_TIMES, 4);
  for (const times of [[], ['08:00', '09:00', '10:00', '11:00', '12:00'], ['08:00', '08:00'], ['24:00'], ['8:00'], ['08:00', 9], 'x']) {
    invalid(JSON.stringify({ workspaces: {}, digest: { times } }));
  }
});

test('parseRegistry (SF-106): the top-level explain settings, each field optional, with defaults; an unknown field inside it is refused', () => {
  assert.deepEqual(explainSettings(parseRegistry('{"workspaces":{}}')), { on: true, language: 'English', model: 'sonnet' });
  assert.deepEqual(explainSettings(parseRegistry('{"workspaces":{},"explain":{}}')), { on: true, language: 'English', model: 'sonnet' });
  assert.deepEqual(explainSettings(parseRegistry('{"workspaces":{},"explain":{"language":" Bulgarian "}}')), { on: true, language: 'Bulgarian', model: 'sonnet' });
  assert.deepEqual(explainSettings(parseRegistry('{"workspaces":{},"explain":{"on":false}}')), { on: false, language: 'English', model: 'sonnet' });
  assert.deepEqual(explainSettings(parseRegistry('{"workspaces":{},"explain":{"on":true,"language":"Deutsch","model":"haiku"}}')), { on: true, language: 'Deutsch', model: 'haiku' });
  for (const bad of [
    { workspaces: {}, explain: { on: true, tone: 'calm' } },
    { workspaces: {}, explain: { on: 'yes' } },
    { workspaces: {}, explain: { language: '' } },
    { workspaces: {}, explain: { model: '' } },
    { workspaces: {}, explain: true },
  ]) {
    invalid(JSON.stringify(bad));
  }
});

test('editedEntry (SF-103): the form\'s fields replace the entry\'s; work_checkout and rules_skip stay', () => {
  const entry = { read_checkout: '/srv/a', work_checkout: '/srv/a', rules_skip: ['x/**'], handoff: 'off' as const, color: 'red' as const, description: 'old', app: 'old' };
  assert.deepEqual(editedEntry(entry, { read_checkout: '/srv/b', description: '', app: '', handoff: 'default', color: 'auto', digest: { track: false, my_work: false } }), { read_checkout: '/srv/b', work_checkout: '/srv/a', rules_skip: ['x/**'] });
  assert.deepEqual(editedEntry(entry, { read_checkout: '/srv/a', description: ' New. ', app: 'shop', handoff: 'checkout', color: 'blue', digest: { track: false, my_work: true } }), {
    read_checkout: '/srv/a', work_checkout: '/srv/a', rules_skip: ['x/**'], handoff: 'checkout', color: 'blue', description: 'New.', app: 'shop', digest: { track: false, my_work: true },
  });
});

test('workspaceColor (SF-084): the configured colour, else the palette entry at the sum of the name\'s UTF-16 code units mod 8', () => {
  assert.equal(workspaceColor('app', 'red'), 'red');
  // a=97, p=112, p=112: 321 mod 8 = 1.
  assert.equal(workspaceColor('app'), 'teal');
  // w=119, e=101, b=98: 318 mod 8 = 6.
  assert.equal(workspaceColor('web'), 'purple');
  assert.equal(workspaceColor('web'), workspaceColor('web'));
});

test('configDir honours SF_CONFIG_DIR, then XDG_CONFIG_HOME, then ~/.config', () => {
  assert.equal(configDir({ SF_CONFIG_DIR: '/c', XDG_CONFIG_HOME: '/x' }), '/c');
  assert.equal(configDir({ XDG_CONFIG_HOME: '/x' }), '/x/software-factory');
  assert.match(configDir({}), /\/\.config\/software-factory$/);
});

test('loadRegistry treats a missing file as empty and round-trips saved registries', async () => {
  const dir = join(temp, 'config');
  assert.deepEqual(await loadRegistry(dir), { workspaces: {} });
  await saveRegistry({ workspaces: { app: entry } }, dir);
  assert.deepEqual(await loadRegistry(dir), { workspaces: { app: entry } });
  assert.equal((await stat(join(dir, 'workspaces.json'))).mode & 0o777, 0o600);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  await writeFile(join(dir, 'workspaces.json'), '{"workspaces":{"Bad":{}}}');
  await assert.rejects(loadRegistry(dir), { code: 'registry_invalid' });
});

// A runner mode that collects its log lines.
function runnerMode(): { mode: RegistryReadMode; lines: string[] } {
  const lines: string[] = [];
  return { mode: { runner: (line) => lines.push(line) }, lines };
}

test('loadRegistry in runner mode leaves out unknown keys of an entry and of its digest, naming both in one line; the default read refuses the file', async () => {
  const dir = join(temp, 'runner-read');
  await mkdir(dir);
  const file = {
    workspaces: {
      app: { read_checkout: '/srv/app', guard: true, future_setting: true, digest: { track: true, later: 'x' } },
      web: { read_checkout: '/srv/web', notify: 'brief' },
    },
    digest: { times: ['08:00'] },
  };
  await writeFile(join(dir, 'workspaces.json'), JSON.stringify(file));
  const { mode, lines } = runnerMode();
  assert.deepEqual(await loadRegistry(dir, mode), {
    workspaces: { app: { read_checkout: '/srv/app', guard: true, digest: { track: true } }, web: { read_checkout: '/srv/web', notify: 'brief' } },
    digest: { times: ['08:00'] },
  });
  assert.deepEqual(lines, ['workspaces.json: this runner ignores settings it does not know (added after it started): workspaces.app.digest.later, workspaces.app.future_setting']);
  // Read at each use: each read that meets them logs them again.
  await loadRegistry(dir, mode);
  assert.equal(lines.length, 2);
  // The default read and an explicit strict one refuse the same file.
  await assert.rejects(loadRegistry(dir), { code: 'registry_invalid' });
  await assert.rejects(loadRegistry(dir, 'strict'), (error: unknown) => error instanceof FactoryError && error.code === 'registry_invalid' && error.message.includes('future_setting'));
  // A file without unknown keys logs nothing.
  const clean = runnerMode();
  await writeFile(join(dir, 'workspaces.json'), JSON.stringify({ workspaces: { web: file.workspaces.web } }));
  assert.deepEqual(await loadRegistry(dir, clean.mode), { workspaces: { web: file.workspaces.web } });
  assert.deepEqual(clean.lines, []);
});

test('runner mode still refuses a wrong known value, an unknown root key, a bad name and a broken cross-field rule, beside an unknown key, logging nothing', () => {
  const files = [
    // A known key with a wrong value, alongside an unknown key in the same digest and in the entry.
    { workspaces: { app: { read_checkout: '/srv/app', future_setting: 1, digest: { track: 'yes', later: true } } } },
    { workspaces: { app: { read_checkout: '/srv/app', future_setting: 1 } }, future_root: true },
    { workspaces: { app: { read_checkout: '/srv/app' } }, digest: { times: ['08:00'], later: true } },
    { workspaces: { Bad: { read_checkout: '/srv/app', future_setting: 1 } } },
    { workspaces: { app: { future_setting: 1 } } },
    { workspaces: { app: { read_checkout: '/srv/app', future_setting: 1, e2e_ports: [3000] } } },
    { workspaces: { app: { read_checkout: '/srv/app', future_setting: 1, auto_land: true } } },
    { workspaces: { app: { read_checkout: '/srv/app', issue_import: { on: true, prefixes: ['ABC'], site: 'a.example.net', hook: 'relative', later: 1 } } } },
  ];
  for (const file of files) {
    const text = JSON.stringify(file);
    for (const mode of ['strict', runnerMode()] as const) {
      const read = mode === 'strict' ? mode : mode.mode;
      assert.throws(() => parseRegistry(text, read), (error: unknown) => error instanceof FactoryError && error.code === 'registry_invalid', `${text} ${mode === 'strict' ? 'strict' : 'runner'}`);
      if (mode !== 'strict') {
        assert.deepEqual(mode.lines, [], text);
      }
    }
  }
  const { mode } = runnerMode();
  assert.throws(() => parseRegistry('{"workspaces":', mode), { code: 'registry_invalid' });
});

test('runner mode: unknown keys in every nested object of an entry, and keys with a line break, a space or __proto__, stay on one quoted line', () => {
  const { mode, lines } = runnerMode();
  const text = JSON.stringify({
    workspaces: {
      app: {
        read_checkout: '/srv/app',
        'line\nbreak': 1,
        'with space': 2,
        plan_revision: { rounds: 2, later: true },
        issue_import: { on: false, prefixes: ['ABC'], site: 'a.example.net', hook: '/hook', later: 1 },
      },
    },
  }).replace('"read_checkout"', '"__proto__":{"x":1},"read_checkout"');
  const registry = parseRegistry(text, mode);
  assert.deepEqual(Object.keys(registry.workspaces.app!).sort(), ['issue_import', 'plan_revision', 'read_checkout']);
  assert.deepEqual(registry.workspaces.app!.plan_revision, { rounds: 2 });
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.split('\n').length, 1, lines[0]);
  for (const name of ['"workspaces.app.line\\nbreak"', '"workspaces.app.with space"', 'workspaces.app.__proto__', 'workspaces.app.plan_revision.later', 'workspaces.app.issue_import.later']) {
    assert.ok(lines[0]!.includes(name), `${name} in ${lines[0]}`);
  }
});

test('setRegistryReadMode makes the reads that name no mode runner reads until strict is set back; saveRegistry stays strict', async () => {
  const dir = join(temp, 'runner-default');
  await mkdir(dir);
  await writeFile(join(dir, 'workspaces.json'), JSON.stringify({ workspaces: { app: { read_checkout: repo, notify: 'off', future_setting: true } } }));
  const { mode, lines } = runnerMode();
  setRegistryReadMode(mode);
  try {
    assert.deepEqual(await resolveWorkspace('app', dir), { name: 'app', readCheckout: repo, workCheckout: repo, configRoot: dir });
    assert.equal(await workspaceNotifyMode('app', dir), 'off');
    assert.equal(lines.length, 2);
    await assert.rejects(saveRegistry({ workspaces: { app: { read_checkout: repo, future_setting: true } as never } }, join(temp, 'runner-save')));
  } finally {
    setRegistryReadMode('strict');
  }
  await assert.rejects(resolveWorkspace('app', dir), { code: 'registry_invalid' });
  // An invalid registry: the notification goes out in full.
  assert.equal(await workspaceNotifyMode('app', dir), 'full');
  assert.equal(lines.length, 2);
});

test('resolveWorkspace verifies that the checkout is a Git work tree root and gives the settings folder that it read; work_checkout is ignored', async () => {
  const dir = join(temp, 'resolve');
  const outside = join(temp, 'plain');
  await mkdir(outside);
  await saveRegistry(
    {
      workspaces: {
        good: { read_checkout: repo, work_checkout: repo },
        sub: { read_checkout: join(repo, 'sub'), work_checkout: repo },
        plain: { read_checkout: repo, work_checkout: outside },
        bare: { read_checkout: join(temp, 'bare.git'), work_checkout: repo },
        gone: { read_checkout: join(temp, 'missing'), work_checkout: repo },
      },
    },
    dir,
  );
  assert.deepEqual(await resolveWorkspace('good', dir), { name: 'good', readCheckout: repo, workCheckout: repo, configRoot: dir });
  // The workspace's own hand-over setting comes along (SF-083).
  await saveRegistry({ workspaces: { off: { read_checkout: repo, handoff: 'off' } } }, join(temp, 'resolve-handoff'));
  assert.deepEqual(await resolveWorkspace('off', join(temp, 'resolve-handoff')), { name: 'off', readCheckout: repo, workCheckout: repo, configRoot: join(temp, 'resolve-handoff'), handoff: 'off' });
  // The ignored work_checkout may point anywhere: the checkout is what counts.
  assert.deepEqual(await resolveWorkspace('plain', dir), { name: 'plain', readCheckout: repo, workCheckout: repo, configRoot: dir });
  for (const name of ['sub', 'bare', 'gone']) {
    await assert.rejects(resolveWorkspace(name, dir), (error: unknown) => {
      assert.ok(error instanceof FactoryError);
      assert.equal(error.code, 'workspace_invalid');
      assert.doesNotMatch(error.message, new RegExp(temp));
      return true;
    }, name);
  }
  for (const name of ['missing', 'constructor', '../good']) {
    await assert.rejects(resolveWorkspace(name, dir), { code: 'workspace_not_found' }, name);
  }
});
