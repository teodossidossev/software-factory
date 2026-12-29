// The workspace's rule checks (src/rule-checks.ts): checks.json read at each call, each rule that
// cannot be parsed one problem and skipped; the pure evaluation of a change against the rules
// (added lines with their new line numbers, added files, file counts, the built-ins, the cut
// Patch, the caps); and sf checks through the command table and from the CLI.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { answerLines, checkArgs, type Command, COMMANDS, type Serve } from '../src/commands.js';
import { FactoryError } from '../src/errors.js';
import type { FileChange } from '../src/jobs.js';
import { addedLines, BUILTIN_MESSAGES, type CheckRule, checksFile, checksLines, readChecks, ruleFindings } from '../src/rule-checks.js';
import { git, newEnv, runCli, serve, stop } from './support/harness.js';

const E2E = { timeout: 120_000 };
const configDir = (name: string): Promise<string> => mkdtemp(join(tmpdir(), `sf-checks-${name}-`));
const write = (dir: string, data: unknown): Promise<void> => writeFile(checksFile(dir), typeof data === 'string' ? data : JSON.stringify(data));

const file = (path: string, status: FileChange['status'] = 'modified', scope: FileChange['scope'] = 'none'): FileChange =>
  ({ path, status, sensitive: 'no', scope, additions: 1, deletions: 0 });
const rule = (id: string, kind: Partial<CheckRule>, rest: Partial<CheckRule> = {}): CheckRule =>
  ({ id, message: `${id} message`, paths: ['**'], except: [], ...kind, ...rest }) as CheckRule;
const NORM = { normFiles: 10, agreedFiles: undefined };
// U+2028, the line separator, never raw in this file.
const LS = String.fromCharCode(0x2028);

// A file's Patch section with the given header lines and hunks.
const section = (path: string, header: string[], hunks: string[][]): string =>
  [`diff --git a/${path} b/${path}`, ...header, ...hunks.flat(), ''].join('\n');
const modified = (path: string, ...hunks: string[][]): string => section(path, ['index 1111111..2222222 100644', `--- a/${path}`, `+++ b/${path}`], hunks);

test('readChecks: one problem per rule that cannot be parsed, which is skipped; no file, no rules; not JSON, one problem; never throws', async () => {
  const dir = await configDir('read');
  // No file: no rules, no problems; the asked workspace is listed without rules.
  assert.deepEqual(await readChecks(undefined, dir), { path: checksFile(dir), file: false, workspace: null, workspaces: [], problems: [] });
  assert.deepEqual(await readChecks('web', dir), { path: checksFile(dir), file: false, workspace: 'web', workspaces: [{ name: 'web', rules: [] }], problems: [] });
  // Not JSON: no rules and one problem.
  await write(dir, '{"version": 1,');
  const notJson = await readChecks(undefined, dir);
  assert.deepEqual([notJson.file, notJson.workspaces, notJson.problems.length], [true, [], 1]);
  assert.match(notJson.problems[0]!, /^checks\.json is not JSON: .*; no rules$/);
  // A file that cannot be read (a directory): no rules and one problem.
  const unreadable = await configDir('read-dir');
  await mkdir(checksFile(unreadable));
  const asDir = await readChecks('web', unreadable);
  assert.deepEqual([asDir.file, asDir.workspaces, asDir.problems.length], [true, [{ name: 'web', rules: [] }], 1]);
  assert.match(asDir.problems[0]!, /^checks\.json cannot be read: .*; no rules$/);
  // The root, the workspaces or a workspace's entry of the wrong shape.
  for (const [data, problem] of [
    [[], 'checks.json: not an object (got []), no rules'],
    [{ version: 1, workspaces: [] }, 'workspaces: not an object (got []), no rules'],
    [{ version: 1, workspaces: { web: {} } }, 'workspaces.web: not a list of rules (got {}), skipped'],
    [{ version: 1, workspaces: { 'Bad Name': [] } }, 'workspaces."Bad Name": not a workspace name, skipped'],
  ] as const) {
    await write(dir, data);
    assert.deepEqual(await readChecks(undefined, dir), { path: checksFile(dir), file: true, workspace: null, workspaces: [], problems: [problem] }, JSON.stringify(data));
  }
  // Each cause of a rule that cannot be parsed, beside one good rule that stays in force.
  const good = { id: 'no-colour', message: 'No colour literal (docs/conventions/style.md)', added_line: '#[0-9a-f]{6}', paths: ['web/**/*.scss'], except: ['web/theme/**'] };
  const bad: Array<[unknown, string]> = [
    ['a rule', 'not an object (got "a rule")'],
    [{ id: 'x', message: 'm', max_files: 3, colour: 'red' }, 'unknown key colour'],
    [{ id: '-x', message: 'm', max_files: 3 }, 'id: not 1 to 64 of a-z, 0-9 and \'-\' starting with a letter or digit (got "-x")'],
    [{ id: 'X', message: 'm', max_files: 3 }, 'id: not 1 to 64 of a-z, 0-9 and \'-\' starting with a letter or digit (got "X")'],
    [{ id: 'a'.repeat(65), message: 'm', max_files: 3 }, `id: not 1 to 64 of a-z, 0-9 and '-' starting with a letter or digit (got "${'a'.repeat(38)}…)`],
    [{ id: 'none', message: 'm' }, 'none of added_line, added_file, max_files, builtin'],
    [{ id: 'two', message: 'm', max_files: 3, added_file: 'a/**' }, 'more than one of added_line, added_file, max_files, builtin (added_file, max_files)'],
    [{ id: 're', message: 'm', added_line: '(' }, 'added_line: does not compile with the u flag: Invalid regular expression: /(/u: Unterminated group'],
    [{ id: 're-u', message: 'm', added_line: '\\-' }, 'added_line: does not compile with the u flag: Invalid regular expression: /\\-/u: Invalid escape'],
    [{ id: 're-long', message: 'm', added_line: 'a'.repeat(501) }, `added_line: not a regular expression of at most 500 characters (got "${'a'.repeat(38)}…)`],
    [{ id: 're-number', message: 'm', added_line: 3 }, 'added_line: not a regular expression of at most 500 characters (got 3)'],
    [{ id: 'up', message: 'm', added_file: '../x/**' }, 'added_file: not a relative glob of at most 200 characters without \'..\' (got "../x/**")'],
    [{ id: 'abs', message: 'm', added_file: '/etc/*' }, 'added_file: not a relative glob of at most 200 characters without \'..\' (got "/etc/*")'],
    [{ id: 'brace', message: 'm', added_file: '{..,docs}/x.md' }, 'added_file: not a relative glob of at most 200 characters without \'..\' (got "{..,docs}/x.md")'],
    [{ id: 'zero', message: 'm', max_files: 0 }, 'max_files: not an integer from 1 to 100000 (got 0)'],
    [{ id: 'half', message: 'm', max_files: 1.5 }, 'max_files: not an integer from 1 to 100000 (got 1.5)'],
    [{ id: 'text', message: 'm', max_files: '3' }, 'max_files: not an integer from 1 to 100000 (got "3")'],
    [{ id: 'bi', builtin: 'no_tests' }, 'builtin: not one of markdown_outside_scope, changed_files_over_norm (got "no_tests")'],
    [{ id: 'no-message', max_files: 3 }, 'message: not one line of 1 to 500 characters (got undefined)'],
    [{ id: 'two-lines', message: 'a\nb', max_files: 3 }, 'message: not one line of 1 to 500 characters (got "a\\nb")'],
    [{ id: 'empty', message: '', max_files: 3 }, 'message: not one line of 1 to 500 characters (got "")'],
    [{ id: 'return', message: 'a\rb', max_files: 3 }, 'message: not one line of 1 to 500 characters (got "a\\rb")'],
    [{ id: 'separator', message: `a${LS}b`, max_files: 3 }, `message: not one line of 1 to 500 characters (got "a${LS}b")`],
    [{ id: 'long', message: 'm'.repeat(501), max_files: 3 }, `message: not one line of 1 to 500 characters (got "${'m'.repeat(38)}…)`],
    [{ id: 'paths', message: 'm', max_files: 3, paths: 'src/**' }, 'paths: not a list of at most 50 globs (got "src/**")'],
    [{ id: 'paths-many', message: 'm', max_files: 3, paths: Array.from({ length: 51 }, (_, index) => `d${index}/**`) }, 'paths: not a list of at most 50 globs (got ["d0/**","d1/**","d2/**","d3/**","d4/**…)'],
    [{ id: 'paths-up', message: 'm', max_files: 3, paths: ['src/**', 'src/../x'] }, 'paths: [1] is not a relative glob of at most 200 characters without \'..\' (got "src/../x")'],
    [{ id: 'paths-long', message: 'm', max_files: 3, paths: ['a'.repeat(201)] }, `paths: [0] is not a relative glob of at most 200 characters without '..' (got "${'a'.repeat(38)}…)`],
    [{ id: 'except', message: 'm', max_files: 3, except: [3] }, 'except: [0] is not a relative glob of at most 200 characters without \'..\' (got 3)'],
    [{ id: 'no-colour', message: 'again', max_files: 3 }, 'id no-colour is already used by an earlier rule'],
    [{ id: 'early-files', message: 'm', max_files: 3, early: true }, 'early: only for added_line and added_file (got max_files)'],
    [{ id: 'early-md', builtin: 'markdown_outside_scope', early: true }, 'early: only for added_line and added_file (got builtin)'],
    [{ id: 'early-yes', message: 'm', added_line: 'x', early: 'yes' }, 'early: not true or false (got "yes")'],
    [{ id: 'early-null', message: 'm', added_file: 'a/**', early: null }, 'early: not true or false (got null)'],
  ];
  await write(dir, { version: 2, extra: true, workspaces: { web: [good, ...bad.map(([raw]) => raw)], api: [{ id: 'md', builtin: 'markdown_outside_scope' }] } });
  const view = await readChecks(undefined, dir);
  assert.deepEqual(view.workspaces, [
    { name: 'web', rules: [{ id: 'no-colour', message: good.message, paths: ['web/**/*.scss'], except: ['web/theme/**'], kind: 'added_line', pattern: '#[0-9a-f]{6}' }] },
    { name: 'api', rules: [{ id: 'md', message: BUILTIN_MESSAGES.markdown_outside_scope, paths: ['**'], except: [], kind: 'builtin', builtin: 'markdown_outside_scope' }] },
  ]);
  assert.deepEqual(view.problems, [
    'version: not 1 (got 2); the file is read as version 1',
    'extra: unknown key, ignored',
    ...bad.map(([, why], index) => `workspaces.web[${index + 1}]: ${why}; skipped`),
  ]);
  // The asked workspace alone, with the whole file's problems; one without an entry has no rules.
  const api = await readChecks('api', dir);
  assert.deepEqual([api.workspace, api.workspaces.map((entry) => entry.name), api.problems], ['api', ['api'], view.problems]);
  assert.deepEqual((await readChecks('docs', dir)).workspaces, [{ name: 'docs', rules: [] }]);
  // Read at each call: a fixed file is seen at once.
  await write(dir, { version: 1, workspaces: { web: [{ id: 'size', message: 'Small changes', max_files: 20 }] } });
  assert.deepEqual(await readChecks('web', dir), {
    path: checksFile(dir), file: true, workspace: 'web', problems: [],
    workspaces: [{ name: 'web', rules: [{ id: 'size', message: 'Small changes', paths: ['**'], except: [], kind: 'max_files', limit: 20 }] }],
  });
  // __proto__ as a workspace's key is its own entry, not the prototype.
  await write(dir, '{"version": 1, "workspaces": {"__proto__": [{"id": "a", "message": "m", "max_files": 1}]}}');
  assert.deepEqual((await readChecks(undefined, dir)).problems, ['workspaces.__proto__: not a workspace name, skipped']);
  // No version: a problem, and the file is read as version 1.
  await write(dir, { workspaces: { web: [{ id: 'size', message: 'Small changes', max_files: 20 }] } });
  const unversioned = await readChecks('web', dir);
  assert.deepEqual([unversioned.workspaces[0]!.rules.map((kept) => kept.id), unversioned.problems], [['size'], ['version: missing; the file is read as version 1']]);
  // What A-2 allows is kept: an empty added_line, a pattern or glob with a tab or a backslash or
  // './', paths: [], and a one-line message with a tab or of blanks only.
  await write(dir, { version: 1, workspaces: { web: [
    { id: 'every', message: 'm', added_line: '' },
    { id: 'tab', message: 'm', added_line: '\t\\d', paths: ['./x/**', 'a\tb/*', 'c\\d/*'] },
    { id: 'nowhere', message: 'm', max_files: 1, paths: [] },
    { id: 'tabbed', message: 'No colour\t(docs/style.md)', max_files: 1 },
    { id: 'blank', message: '  ', max_files: 1 },
  ] } });
  const allowed = await readChecks('web', dir);
  assert.deepEqual([allowed.workspaces[0]!.rules.map((kept) => kept.id), allowed.problems], [['every', 'tab', 'nowhere', 'tabbed', 'blank'], []]);
  assert.equal(allowed.workspaces[0]!.rules[3]!.message, 'No colour\t(docs/style.md)');
});

test('the mark early: kept on added_line and added_file, false the same as none, and only a marked rule\'s findings carry it', async () => {
  const dir = await configDir('early');
  await write(dir, { version: 1, workspaces: { web: [
    { id: 'todo', message: 'No TODO', added_line: 'TODO', early: true },
    { id: 'sql', message: 'No SQL', added_file: '**/*.sql', early: true },
    { id: 'fixme', message: 'No FIXME', added_line: 'FIXME', early: false },
    { id: 'size', message: 'Small', max_files: 1, early: false },
  ] } });
  const { workspaces: [web], problems } = await readChecks('web', dir);
  assert.deepEqual(problems, []);
  assert.deepEqual(web!.rules.map((kept) => [kept.id, 'early' in kept ? kept.early : 'none']), [['todo', true], ['sql', true], ['fixme', 'none'], ['size', 'none']]);
  const patch = modified('a.ts', ['@@ -0,0 +1,2 @@', '+// TODO', '+// FIXME']);
  assert.deepEqual(ruleFindings(web!.rules, { files: [file('a.ts'), file('db/x.sql', 'added')], patch, truncated: false }, NORM).findings, [
    { rule: 'todo', message: 'No TODO', path: 'a.ts', lines: [1], matches: 1, early: true },
    { rule: 'sql', message: 'No SQL', path: 'db/x.sql', lines: [], early: true },
    { rule: 'fixme', message: 'No FIXME', path: 'a.ts', lines: [2], matches: 1 },
    { rule: 'size', message: 'Small', path: '.', lines: [], count: 2, limit: 1 },
  ]);
  // The end of the line in sf checks, after the excepted paths where a rule has them.
  const lines = checksLines({ path: 'c', file: true, workspace: null, problems: [], workspaces: [{ name: 'web', rules: [{ ...web!.rules[0]!, except: ['old/**'] }, ...web!.rules.slice(1)] }] });
  assert.deepEqual(lines.filter((line) => /^ {2}\S/.test(line)), [
    '  todo  added_line /TODO/  paths **  except old/**  early', '  sql  added_file **/*.sql  paths **  early', '  fixme  added_line /FIXME/  paths **', '  size  max_files 1  paths **',
  ]);
});

test('ruleFindings: added_line on added lines only, with their new line numbers, paths and except applied; added_file on added files only; max_files over the matching files', () => {
  const patch = [
    modified('web/app.scss',
      ['@@ -1,3 +1,4 @@', ' keep', '-old: #ffffff;', '+new: #ffffff;', '+other: red;', ' tail'],
      ['@@ -10,2 +11,4 @@', ' ctx', '-gone', '+a: #abc123;', '\\ No newline at end of file', '+b: #000000;', ' ctx2']),
    modified('web/theme/colours.scss', ['@@ -1 +1 @@', '-x', '+primary: #123456;']),
    modified('src/only-removed.scss', ['@@ -4,2 +4,1 @@', ' keep', '-old: #ffffff;']),
    section('web/gone.scss', ['deleted file mode 100644', 'index 1111111..0000000', '--- a/web/gone.scss', '+++ /dev/null'], [['@@ -1 +0,0 @@', '-a: #ffffff;']]),
    section('web/new.ts', ['new file mode 100644', 'index 0000000..3333333', '--- /dev/null', '+++ b/web/new.ts'], [['@@ -0,0 +1,2 @@', '+const c = "#00ff00";', '+export {};']]),
    section('web/new.spec.ts', ['new file mode 100644', 'index 0000000..4444444', '--- /dev/null', '+++ b/web/new.spec.ts'], [['@@ -0,0 +1 @@', '+test();']]),
    modified('web/old.spec.ts', ['@@ -1 +1 @@', '-a', '+b']),
  ].join('');
  const files = [
    file('web/app.scss'), file('web/theme/colours.scss'), file('src/only-removed.scss'), file('web/gone.scss', 'deleted'),
    file('web/new.ts', 'added'), file('web/new.spec.ts', 'added'), file('web/old.spec.ts'),
  ];
  assert.deepEqual(addedLines(modified('web/app.scss', ['@@ -1,3 +1,4 @@', ' keep', '-old', '+new', '+other', ' tail'])), [{ line: 2, text: 'new' }, { line: 3, text: 'other' }]);
  const colour = rule('no-colour', { kind: 'added_line', pattern: '#[0-9a-f]{6}' }, { paths: ['web/**', 'src/**'], except: ['web/theme/**'] });
  const spec = rule('no-spec', { kind: 'added_file', pattern: '**/*.spec.ts' });
  const few = rule('few', { kind: 'max_files', limit: 3 }, { paths: ['web/**'] });
  const enough = rule('enough', { kind: 'max_files', limit: 7 });
  const { findings, more, unchecked } = ruleFindings([colour, spec, few, enough], { files, patch, truncated: false }, NORM);
  assert.deepEqual(findings, [
    { rule: 'no-colour', message: 'no-colour message', path: 'web/app.scss', lines: [2, 12, 13], matches: 3 },
    { rule: 'no-colour', message: 'no-colour message', path: 'web/new.ts', lines: [1], matches: 1 },
    { rule: 'no-spec', message: 'no-spec message', path: 'web/new.spec.ts', lines: [] },
    { rule: 'few', message: 'few message', path: '.', lines: [], count: 6, limit: 3 },
  ]);
  assert.deepEqual([more, unchecked], [0, 0]);
  // added_file takes paths and except too.
  const specOutside = rule('no-spec', { kind: 'added_file', pattern: '**/*.spec.ts' }, { except: ['web/**'] });
  assert.deepEqual(ruleFindings([specOutside], { files, patch, truncated: false }, NORM).findings, []);
  // A renamed file's added lines are read from its section under the new path.
  const renamed = section('web/b.scss', ['similarity index 80%', 'rename from web/a.scss', 'rename to web/b.scss', 'index 1111111..2222222 100644', '--- a/web/a.scss', '+++ b/web/b.scss'], [['@@ -5,2 +5,2 @@', ' x', '-y', '+z: #aaaaaa;']]);
  assert.deepEqual(ruleFindings([colour], { files: [{ ...file('web/b.scss', 'renamed'), from: 'web/a.scss' }], patch: renamed, truncated: false }, NORM).findings,
    [{ rule: 'no-colour', message: 'no-colour message', path: 'web/b.scss', lines: [6], matches: 1 }]);
  // An empty added_line matches every added line; a tab in a pattern matches a tab; paths: [] matches no file.
  const every = rule('every', { kind: 'added_line', pattern: '' }, { paths: ['web/app.scss'] });
  const tab = rule('tab', { kind: 'added_line', pattern: '^\t' });
  const nowhere = rule('nowhere', { kind: 'max_files', limit: 1 }, { paths: [] });
  const tabbed = modified('t.ts', ['@@ -0,0 +1,2 @@', '+\tx', '+y']);
  assert.deepEqual(ruleFindings([every, tab, nowhere], { files: [...files, file('t.ts')], patch: patch + tabbed, truncated: false }, NORM).findings, [
    { rule: 'every', message: 'every message', path: 'web/app.scss', lines: [2, 3, 12, 13], matches: 4 },
    { rule: 'tab', message: 'tab message', path: 't.ts', lines: [1], matches: 1 },
  ]);
  // A changed path with a newline: a rule without paths (['**']) and a '*' or '**' match it too.
  const odd = [file('web/a\nb.sql', 'added'), file('src/c\n.ts', 'added')];
  const sql = rule('no-sql', { kind: 'added_file', pattern: '**/*.sql' });
  const one = rule('one', { kind: 'max_files', limit: 1 });
  const src = rule('src', { kind: 'max_files', limit: 0 }, { paths: ['src/*'] });
  assert.deepEqual(ruleFindings([sql, one, src], { files: odd, patch: '', truncated: false }, NORM).findings, [
    { rule: 'no-sql', message: 'no-sql message', path: 'web/a\nb.sql', lines: [] },
    { rule: 'one', message: 'one message', path: '.', lines: [], count: 2, limit: 1 },
    { rule: 'src', message: 'src message', path: '.', lines: [], count: 1, limit: 0 },
  ]);
});

test('ruleFindings: added_line reads the added lines of paths with a space from a real git diff, whose ---/+++ lines end with a tab', async (t) => {
  const repo = await mkdtemp(join(tmpdir(), 'sf-checks-spaces-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  git(repo, 'init', '-q');
  await writeFile(join(repo, 'my file.ts'), 'a\n');
  await writeFile(join(repo, 'café x.ts'), 'a\n');
  await writeFile(join(repo, 'old name.ts'), 'a\nb\nc\nd\ne\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  await writeFile(join(repo, 'my file.ts'), 'a\nb: #ffffff;\n');
  await writeFile(join(repo, 'café x.ts'), 'a\nc: #ffffff;\n');
  await writeFile(join(repo, 'new one.ts'), 'd: #ffffff;\n');
  git(repo, 'mv', 'old name.ts', 'new name.ts');
  // An added line that reads like a +++ header and ends with a tab stays as it is.
  await writeFile(join(repo, 'new name.ts'), 'a\nb\nc\nd\ne\n++ e: #ffffff;\t\n');
  git(repo, 'add', '-A');
  const patch = git(repo, '-c', 'core.quotePath=true', 'diff', '--cached', '--no-color', '-M');
  // The header format this test is about: Git ends a ---/+++ path with a space with a tab, quoted or not.
  for (const header of ['--- a/my file.ts\t', '+++ b/my file.ts\t', '+++ "b/caf\\303\\251 x.ts"\t', '+++ b/new one.ts\t', '--- a/old name.ts\t', '+++ b/new name.ts\t']) {
    assert.ok(patch.split('\n').includes(header), header);
  }
  const files = [file('my file.ts'), file('café x.ts'), file('new one.ts', 'added'), { ...file('new name.ts', 'renamed'), from: 'old name.ts' }];
  const colour = rule('no-colour', { kind: 'added_line', pattern: '#[0-9a-f]{6}' });
  const tab = rule('tab', { kind: 'added_line', pattern: '\t$' });
  const found = ruleFindings([colour, tab], { files, patch, truncated: false }, NORM);
  assert.deepEqual(found, {
    findings: [
      { rule: 'no-colour', message: 'no-colour message', path: 'my file.ts', lines: [2], matches: 1 },
      { rule: 'no-colour', message: 'no-colour message', path: 'café x.ts', lines: [2], matches: 1 },
      { rule: 'no-colour', message: 'no-colour message', path: 'new one.ts', lines: [1], matches: 1 },
      { rule: 'no-colour', message: 'no-colour message', path: 'new name.ts', lines: [6], matches: 1 },
      { rule: 'tab', message: 'tab message', path: 'new name.ts', lines: [6], matches: 1 },
    ],
    more: 0, unchecked: 0,
  });
});

test('ruleFindings: markdown_outside_scope for a changed Markdown file not in scope, every one without scope; changed_files_over_norm over the norm, over agreed_files when it is given', () => {
  const markdown = rule('md', { kind: 'builtin', builtin: 'markdown_outside_scope' }, { message: BUILTIN_MESSAGES.markdown_outside_scope, except: ['CHANGELOG.md'] });
  const scoped = [
    file('docs/in.md', 'modified', 'in'), file('docs/out.md', 'modified', 'out'), file('README.MD', 'deleted', 'out'),
    file('docs/new.Md', 'added', 'out'), file('CHANGELOG.md', 'modified', 'out'), file('src/a.ts', 'modified', 'out'),
  ];
  const md = (path: string) => ({ rule: 'md', message: BUILTIN_MESSAGES.markdown_outside_scope, path, lines: [] });
  assert.deepEqual(ruleFindings([markdown], { files: scoped, patch: '', truncated: false }, NORM).findings, [md('docs/out.md'), md('README.MD'), md('docs/new.Md')]);
  // Without scope: every changed Markdown file counts.
  const unscoped = [file('docs/in.md'), file('src/a.ts'), file('notes.md', 'added')];
  assert.deepEqual(ruleFindings([markdown], { files: unscoped, patch: '', truncated: false }, NORM).findings, [md('docs/in.md'), md('notes.md')]);
  // A path with a newline is among every path: both built-ins without paths count it.
  const newline = [file('docs/a\nb.md', 'added'), file('src/c\nd.ts')];
  assert.deepEqual(ruleFindings([markdown], { files: newline, patch: '', truncated: false }, NORM).findings, [md('docs/a\nb.md')]);
  const sizeAll = rule('size', { kind: 'builtin', builtin: 'changed_files_over_norm' }, { message: BUILTIN_MESSAGES.changed_files_over_norm });
  assert.deepEqual(ruleFindings([sizeAll], { files: newline, patch: '', truncated: false }, { normFiles: 1, agreedFiles: undefined }).findings,
    [{ rule: 'size', message: BUILTIN_MESSAGES.changed_files_over_norm, path: '.', lines: [], count: 2, limit: 1 }]);
  assert.equal(BUILTIN_MESSAGES.markdown_outside_scope, 'A Markdown file changed that the Task\'s scope does not list: a job changes Markdown only where its Task names the file.');

  const size = rule('size', { kind: 'builtin', builtin: 'changed_files_over_norm' }, { message: BUILTIN_MESSAGES.changed_files_over_norm, except: ['**/*.snap'] });
  const many = [...Array.from({ length: 11 }, (_, index) => file(`src/f${index}.ts`)), file('test/a.snap'), file('test/b.snap')];
  const over = (count: number, limit: number) => [{ rule: 'size', message: BUILTIN_MESSAGES.changed_files_over_norm, path: '.', lines: [], count, limit }];
  assert.deepEqual(ruleFindings([size], { files: many, patch: '', truncated: false }, NORM).findings, over(11, 10));
  assert.deepEqual(ruleFindings([size], { files: many.slice(0, 10), patch: '', truncated: false }, NORM).findings, []);
  assert.deepEqual(ruleFindings([size], { files: many, patch: '', truncated: false }, { normFiles: 10, agreedFiles: 11 }).findings, []);
  assert.deepEqual(ruleFindings([size], { files: many, patch: '', truncated: false }, { normFiles: 10, agreedFiles: 5 }).findings, over(11, 5));
  assert.deepEqual(ruleFindings([size], { files: many, patch: '', truncated: false }, { normFiles: 20, agreedFiles: undefined }).findings, []);
  assert.equal(BUILTIN_MESSAGES.changed_files_over_norm, 'The change has more files than the workspace\'s norm (slice.change_max_files of norms.json), and the Task states no agreement of the user (agreed_files).');
});

test('ruleFindings: a file the truncated Patch cut off is not checked for added lines; at most 100 findings, the rest counted; a line is tested on its first 2,000 characters', () => {
  const todo = rule('todo', { kind: 'added_line', pattern: 'TODO' });
  // The Patch was cut inside b.ts: its first lines are checked, c.ts (after the cut) is not.
  const cut = [modified('a.ts', ['@@ -1 +1 @@', '-x', '+// TODO a']), `diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -1,3 +1,3 @@\n+// TODO b\n+// TO`].join('');
  const files = [file('a.ts'), file('b.ts'), file('c.ts'), file('d.ts', 'deleted')];
  assert.deepEqual(ruleFindings([todo], { files, patch: cut, truncated: true }, NORM), {
    findings: [
      { rule: 'todo', message: 'todo message', path: 'a.ts', lines: [1], matches: 1 },
      { rule: 'todo', message: 'todo message', path: 'b.ts', lines: [1], matches: 1 },
    ],
    more: 0, unchecked: 1,
  });
  // A file without a section in a whole Patch, or without added lines (a mode change), is not counted as cut off.
  assert.equal(ruleFindings([todo], { files: [file('c.ts')], patch: '', truncated: false }, NORM).unchecked, 0);
  assert.equal(ruleFindings([todo], { files: [{ ...file('e.sh'), additions: 0 }], patch: cut, truncated: true }, NORM).unchecked, 0);

  // 120 files of one line each: the first 100 findings, 20 more; at most 10 line numbers each.
  const many = Array.from({ length: 120 }, (_, index) => `f${String(index).padStart(3, '0')}.ts`);
  const patch = many.map((path) => modified(path, ['@@ -0,0 +1,12 @@', ...Array.from({ length: 12 }, () => '+// TODO')])).join('');
  const capped = ruleFindings([todo], { files: many.map((path) => file(path)), patch, truncated: false }, NORM);
  assert.deepEqual([capped.findings.length, capped.more, capped.findings[99]!.path], [100, 20, 'f099.ts']);
  assert.deepEqual([capped.findings[0]!.lines, capped.findings[0]!.matches], [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 12]);
  // The order: the rules, then the files; the whole-change finding of a later rule is among the rest.
  const later = ruleFindings([todo, rule('few', { kind: 'max_files', limit: 1 })], { files: many.map((path) => file(path)), patch, truncated: false }, NORM);
  assert.deepEqual([later.findings.length, later.more, later.findings.some((finding) => finding.rule === 'few')], [100, 21, false]);

  // A line is tested on its first 2,000 characters (code points), never past them.
  const end = rule('end', { kind: 'added_line', pattern: 'X$' });
  const lineOf = (text: string) => modified('long.ts', ['@@ -0,0 +1 @@', `+${text}`]);
  const tested = (text: string) => ruleFindings([end], { files: [file('long.ts')], patch: lineOf(text), truncated: false }, NORM).findings.length;
  assert.equal(tested(`${'a'.repeat(1999)}X`), 1);
  assert.equal(tested(`${'a'.repeat(2000)}X`), 0);
  assert.equal(tested(`${'😀'.repeat(1999)}X`), 1);
  assert.equal(tested(`${'😀'.repeat(2000)}X`), 0);
});

test('sf checks through the command table and from the CLI: the rules of a workspace with their messages, then the problems; exit 0 with problems', E2E, async () => {
  assert.deepEqual(checkArgs(COMMANDS.checks, []).args, []);
  assert.deepEqual(checkArgs(COMMANDS.checks, ['web']).args, ['web']);
  assert.throws(() => checkArgs(COMMANDS.checks, ['web', 'api']), (error: unknown) => error instanceof FactoryError && error.code === 'bad_request' && error.message === 'checks needs [workspace].');
  assert.throws(() => checkArgs(COMMANDS.checks, ['bad name']), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_name');
  assert.equal(COMMANDS.checks.openWhileUpdating, true);
  // Every line stays one: a line break or control character in the path or a problem is escaped.
  assert.deepEqual(checksLines({ path: 'c\nd/checks.json', file: true, workspace: null, workspaces: [], problems: [`a\nb${LS}c\td`] }),
    ['checks: c\\u000ad/checks.json', 'problems:', '  a\\u000ab\\u2028c\\u0009d']);
  const rules = {
    version: 1,
    workspaces: {
      web: [
        { id: 'no-colour', message: 'No colour literal (docs/conventions/style.md)', added_line: '#[0-9a-f]{6}\\b', paths: ['web/**/*.scss', 'web/**/*.ts'], except: ['web/theme/**'] },
        { id: 'md', builtin: 'markdown_outside_scope' },
        { id: 'broken', message: 'm', added_line: '(' },
      ],
      api: [
        { id: 'small', message: 'At most 30 files', max_files: 30, paths: ['src/**'] }, { id: 'no-sql', message: 'No SQL file', added_file: '**/*.sql' },
        { id: 'tabs', message: 'No tab\tindent, nowhere\u001b[2J yet', added_line: '^\t', paths: [], except: ['a\tb/**'] },
      ],
    },
  };
  const problem = 'workspaces.web[2]: added_line: does not compile with the u flag: Invalid regular expression: /(/u: Unterminated group; skipped';
  const webLines = (path: string) => [
    `checks: ${path} (workspace web)`,
    'web:',
    '  no-colour  added_line /#[0-9a-f]{6}\\b/  paths web/**/*.scss, web/**/*.ts  except web/theme/**',
    '    No colour literal (docs/conventions/style.md)',
    '  md  builtin markdown_outside_scope  paths **',
    `    ${BUILTIN_MESSAGES.markdown_outside_scope}`,
    'problems:',
    `  ${problem}`,
  ];
  // Through the command table, the configuration directory from SF_CONFIG_DIR.
  const dir = await configDir('table');
  const before = process.env.SF_CONFIG_DIR;
  process.env.SF_CONFIG_DIR = dir;
  try {
    const command: Command = COMMANDS.checks;
    const shown = async (args: string[]) => answerLines(command, await command.run({} as Serve, args, {}) as Record<string, unknown>, {});
    assert.deepEqual(await shown([]), { lines: [`checks: ${checksFile(dir)} (no file)`], failed: false });
    assert.deepEqual(await shown(['web']), { lines: [`checks: ${checksFile(dir)} (no file)`, 'web:', '  (no rules)'], failed: false });
    await write(dir, rules);
    assert.deepEqual(await shown(['web']), { lines: webLines(checksFile(dir)), failed: false });
    assert.deepEqual((await shown(['docs'])).lines, [`checks: ${checksFile(dir)} (workspace docs)`, 'docs:', '  (no rules)', 'problems:', `  ${problem}`]);
  } finally {
    if (before === undefined) {
      delete process.env.SF_CONFIG_DIR;
    } else {
      process.env.SF_CONFIG_DIR = before;
    }
  }
  // From the CLI, through sf serve: exit 0 with problems.
  const env = await newEnv('checks-cli');
  const served = await serve(env);
  try {
    const path = join(env.config, 'checks.json');
    const none = await runCli(env, ['checks']);
    assert.equal(none.code, 0, none.stderr);
    assert.equal(none.stdout, `checks: ${path} (no file)\n`);
    await mkdir(env.config, { recursive: true });
    await write(env.config, rules);
    const web = await runCli(env, ['checks', 'web']);
    assert.equal(web.code, 0, web.stderr);
    assert.equal(web.stdout, [...webLines(path), ''].join('\n'));
    const all = await runCli(env, ['checks']);
    assert.equal(all.code, 0, all.stderr);
    assert.equal(all.stdout, [
      `checks: ${path}`,
      ...webLines(path).slice(1, -2),
      'api:',
      '  small  max_files 30  paths src/**',
      '    At most 30 files',
      '  no-sql  added_file **/*.sql  paths **',
      '    No SQL file',
      '  tabs  added_line /^\\u0009/  paths (none)  except a\\u0009b/**',
      '    No tab\tindent, nowhere\\u001b[2J yet',
      'problems:',
      `  ${problem}`,
      '',
    ].join('\n'));
    const tooMany = await runCli(env, ['checks', 'web', 'api']);
    assert.equal(tooMany.code, 2);
    // A file that is not JSON: the parser's message may quote it, line breaks and all; the
    // problem stays on its line.
    await write(env.config, 'nope\n\u001b[2J\n');
    const broken = await runCli(env, ['checks']);
    assert.equal(broken.code, 0, broken.stderr);
    const brokenLines = broken.stdout.split('\n');
    assert.deepEqual([brokenLines.length, brokenLines[0], brokenLines[1], brokenLines[3]], [4, `checks: ${path}`, 'problems:', '']);
    assert.match(brokenLines[2]!, /^ {2}checks\.json is not JSON: .*"nope\\u000a\\u001b\[2J\\u000a" is not valid JSON; no rules$/);
    assert.doesNotMatch(brokenLines[2]!, /\u001b/);
  } finally {
    await stop(served);
  }
});
