// Unit tests for the Task file: the front-matter check and the write into the work checkout.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import type { FixStage } from '../src/fix-history.js';
import { type Job, JobStore } from '../src/jobs.js';
import type { Workspace } from '../src/registry.js';
import { appendFix, checkNeed, checkTaskContent, isDraft, jiraTaskPoints, landsAfter, MAX_TASK_BYTES, mayTouch, parseFrontMatter, splitAdvice, taskAgreedFiles, taskFixSession, taskImportant, taskReview, taskScope, taskSha256, taskSize, taskSlice, withFrontMatterOf, withPointsLine, writeTask, writeTaskWithText } from '../src/task-file.js';
import { attachmentReferences } from '../src/attachments.js';
import { createHash } from 'node:crypto';
import { JIRA_PLAN_CONFLICT, jiraSourceOf, jiraTitle, readJiraPlan, refreshedJiraPlan, renderJiraPlan, SNAPSHOT_CLOSE, SNAPSHOT_OPEN } from '../src/jira-plan.js';

const VALID = '---\nticket: PROJ-1\ntitle: Export as CSV\nbase: master\n---\n\n# PROJ-1: Export as CSV\n';
// appendFix's job and staged inputs (src/fix-history.ts has the Fix history's own tests).
const FIX_STAGE: FixStage = { ledger: null, action: 'fix', by: 'factory', counts: {} };
const fixJob = (): Job => ({
  workspace: 'app', ticket: 'PROJ-1', branch: 'PROJ-1-x', base: 'master', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null,
  worktree: null, prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'awaiting_review',
  iteration: 1, session_id: null, mr: null, created_at: '2026-12-13T10:00:00.000Z', updated_at: '2026-12-13T10:00:00.000Z',
});

let temp: string;
let jobs: JobStore;

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-task-')));
  jobs = new JobStore(join(temp, 'state'));
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

async function newWorkspace(name: string): Promise<Workspace> {
  const repo = join(temp, name);
  execFileSync('git', ['init', '-q', repo]);
  return { name, readCheckout: repo, workCheckout: repo };
}

function refused(content: string, ticket = 'PROJ-1'): void {
  assert.throws(() => checkTaskContent(ticket, content), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_content', content.slice(0, 60));
}

test('checkTaskContent accepts the handbook format, comments, quotes and CRLF', () => {
  assert.equal(checkTaskContent('PROJ-1', VALID).toString('utf8'), VALID);
  checkTaskContent('PROJ-1', '---\nticket: PROJ-1\ntitle: "Quoted: title"\nbase: master          # branch to start from\n---\n');
  checkTaskContent('PROJ-1', '---\r\nticket: PROJ-1\r\ntitle: T\r\nbase: feature/x\r\n---\r\nbody\r\n');
  checkTaskContent('PROJ-1', `---\nticket: PROJ-1\ntitle: Б\nbase: m\n---\n${'я'.repeat((MAX_TASK_BYTES - 64) / 2)}`);
});

test('checkTaskContent refuses content without a matching front matter', () => {
  refused('');
  refused('# PROJ-1\n');
  refused(`\n${VALID}`);
  refused('---\nticket: PROJ-1\ntitle: T\nbase: master\n');
  refused(VALID.replace('ticket: PROJ-1', 'ticket: PROJ-2'));
  refused(VALID.replace('ticket: PROJ-1\n', ''));
  refused(VALID.replace('title: Export as CSV\n', ''));
  refused(VALID.replace('base: master', 'base:'));
  refused(VALID.replace('base: master', 'base:   # comment only'));
  refused(VALID, 'proj-1');
  refused(`${VALID}a\0b`);
  refused(`${VALID}\ud800`);
  refused(`${VALID}${'x'.repeat(MAX_TASK_BYTES)}`);
});

test('checkTaskContent checks continues: not the base, not a protected branch, a valid branch name; without it nothing changes', () => {
  const withContinues = (value: string, base = 'master'): string => VALID.replace('base: master', `base: ${base}\ncontinues: ${value}`);
  const message = (content: string): string => {
    try {
      checkTaskContent('PROJ-1', content);
    } catch (error) {
      assert.ok(error instanceof FactoryError && error.code === 'invalid_content', String(error));
      return error.message;
    }
    return 'accepted';
  };
  assert.equal(message(VALID), 'accepted');
  for (const name of ['feature/csv', 'PROJ-1-export', 'release_2.1', 'a.b/c-d']) {
    assert.equal(message(withContinues(name)), 'accepted', name);
  }
  assert.equal(message(withContinues('feature/csv  # the open MR')), 'accepted');
  assert.equal(message(withContinues('feature/x', 'feature/x')), '"continues" must differ from "base".');
  assert.equal(message(withContinues('main')), '"continues" must not be a protected branch (main).');
  assert.equal(message(withContinues('master', 'develop')), '"continues" must not be a protected branch (master).');
  for (const name of ['', '-x', '/x', 'x/', 'x.', 'x.lock', 'a..b', 'a//b', 'a b', 'a~1', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', 'ü']) {
    assert.equal(message(withContinues(name)), '"continues" must be a valid branch name.', JSON.stringify(name));
  }
});

test('writeTask creates and replaces the Task file atomically and excludes the folder once', async () => {
  const workspace = await newWorkspace('write');
  const created = await writeTask(workspace, 'PROJ-1', VALID, jobs);
  assert.equal(created.path, '.software-factory/PROJ-1.md');
  assert.equal(created.status, 'created');
  assert.equal(created.bytes, Buffer.byteLength(VALID));
  assert.match(created.sha256, /^[0-9a-f]{64}$/);
  const target = join(workspace.workCheckout, created.path);
  assert.equal(await readFile(target, 'utf8'), VALID);
  assert.equal((await stat(target)).mode & 0o777, 0o600);
  assert.equal((await stat(join(workspace.workCheckout, '.software-factory'))).mode & 0o777, 0o700);

  const second = `${VALID}\n## Fix 1\n`;
  const replaced = await writeTask(workspace, 'PROJ-1', second, jobs);
  assert.equal(replaced.status, 'replaced');
  assert.equal(await readFile(target, 'utf8'), second);
  assert.deepEqual(await readdir(join(workspace.workCheckout, '.software-factory')), ['PROJ-1.md']);

  const exclude = await readFile(join(workspace.workCheckout, '.git', 'info', 'exclude'), 'utf8');
  assert.equal(exclude.split('\n').filter((line) => line === '.software-factory/').length, 1);
  const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: workspace.workCheckout, encoding: 'utf8' });
  assert.equal(status, '');
  await assert.rejects(stat(join(workspace.workCheckout, '.gitignore')), { code: 'ENOENT' });
});

test('writeTask appends to an existing exclude without a trailing newline and keeps an existing entry', async () => {
  const workspace = await newWorkspace('exclude');
  const excludePath = join(workspace.workCheckout, '.git', 'info', 'exclude');
  await writeFile(excludePath, '*.log');
  await writeTask(workspace, 'PROJ-1', VALID, jobs);
  assert.equal(await readFile(excludePath, 'utf8'), '*.log\n.software-factory/\n');

  const other = await newWorkspace('exclude-present');
  const otherPath = join(other.workCheckout, '.git', 'info', 'exclude');
  await writeFile(otherPath, '/.software-factory/\n');
  await writeTask(other, 'PROJ-1', VALID, jobs);
  assert.equal(await readFile(otherPath, 'utf8'), '/.software-factory/\n');
});

test('writeTask refuses bad tickets and symlinks on the way', async () => {
  const workspace = await newWorkspace('symlink');
  for (const ticket of ['', '../x', '.hidden', 'a/b', 'x'.repeat(65)]) {
    await assert.rejects(writeTask(workspace, ticket, VALID.replace('PROJ-1', ticket), jobs), { code: 'invalid_ticket' }, ticket);
  }
  const elsewhere = join(temp, 'elsewhere');
  await mkdir(elsewhere);
  await symlink(elsewhere, join(workspace.workCheckout, '.software-factory'));
  await assert.rejects(writeTask(workspace, 'PROJ-1', VALID, jobs), { code: 'forbidden_path' });
  assert.deepEqual(await readdir(elsewhere), []);

  const linked = await newWorkspace('file-symlink');
  await mkdir(join(linked.workCheckout, '.software-factory'));
  await writeFile(join(elsewhere, 'target.md'), 'keep');
  await symlink(join(elsewhere, 'target.md'), join(linked.workCheckout, '.software-factory', 'PROJ-1.md'));
  await assert.rejects(writeTask(linked, 'PROJ-1', VALID, jobs), { code: 'forbidden_path' });
  assert.equal(await readFile(join(elsewhere, 'target.md'), 'utf8'), 'keep');
});

test('taskScope reads scope: in the forms of may_touch; no field or an empty list declares none (SF-053)', () => {
  const fields = (text: string) => parseFrontMatter(`---\nticket: T-1\ntitle: t\nbase: main\n${text}\n---\n`)!;
  assert.deepEqual(taskScope(fields('scope: [src/a.ts, test/**]')), ['src/a.ts', 'test/**']);
  assert.deepEqual(taskScope(fields('scope: src/a.ts, "docs/*.md"  # the files of the ticket')), ['src/a.ts', 'docs/*.md']);
  assert.deepEqual(taskScope(fields('scope: src/a.ts README.md')), ['src/a.ts', 'README.md']);
  assert.equal(taskScope(fields('may_touch: [package.json]')), undefined);
  assert.equal(taskScope(fields('scope:')), undefined);
  assert.equal(taskScope(fields('scope: []')), undefined);
  // Parsed next to may_touch, independently.
  const both = fields('may_touch: [package.json]\nscope: [src/**]');
  assert.deepEqual([mayTouch(both), taskScope(both)], [['package.json'], ['src/**']]);
});

test('taskReview (SF-131) reads review: claude or codex, quoted or with a comment too; any other value or no key is undefined', () => {
  const fields = (text: string) => parseFrontMatter(`---\nticket: T-1\ntitle: t\nbase: main\n${text}\n---\n`)!;
  assert.equal(taskReview(fields('review: claude')), 'claude');
  assert.equal(taskReview(fields('review: "codex"  # the gate alone')), 'codex');
  for (const other of ['review: Claude', 'review: both', 'review:', 'scope: [a]']) {
    assert.equal(taskReview(fields(other)), undefined, other);
  }
});

test('taskFixSession (SF-316) reads fix_session: fresh or resume, quoted or with a comment too; any other value or no key is undefined, so the setting decides', () => {
  const fields = (text: string) => parseFrontMatter(`---\nticket: T-1\ntitle: t\nbase: main\n${text}\n---\n`)!;
  assert.equal(taskFixSession(fields('fix_session: fresh')), 'fresh');
  assert.equal(taskFixSession(fields('fix_session: "resume"  # one session')), 'resume');
  for (const other of ['fix_session: Fresh', 'fix_session: alternate', 'fix_session:', 'review: claude']) {
    assert.equal(taskFixSession(fields(other)), undefined, other);
  }
});

test('taskImportant (SF-297) is true for important: true, quoted or with a comment too; any other value or no key is not important', () => {
  const fields = (text: string) => parseFrontMatter(`---\nticket: T-1\ntitle: t\nbase: main\n${text}\n---\n`)!;
  assert.equal(taskImportant(fields('important: true')), true);
  assert.equal(taskImportant(fields('important: "true"  # the user said so')), true);
  for (const other of ['important: True', 'important: yes', 'important:', 'scope: [a]']) {
    assert.equal(taskImportant(fields(other)), false, other);
  }
});

test('taskSize (SF-219) reads size: small, medium or complex, quoted or with a comment too; absent or any other value is medium', () => {
  const fields = (text: string) => parseFrontMatter(`---\nticket: T-1\ntitle: t\nbase: main\n${text}\n---\n`)!;
  assert.equal(taskSize(fields('size: small')), 'small');
  assert.equal(taskSize(fields('size: medium')), 'medium');
  assert.equal(taskSize(fields('size: "complex"  # the planner\'s estimate')), 'complex');
  for (const other of ['size: Complex', 'size: large', 'size:', 'scope: [a]']) {
    assert.equal(taskSize(fields(other)), 'medium', other);
  }
});

test('taskAgreedFiles: an integer from 1 to 100000, else none', () => {
  const fields = (text: string) => parseFrontMatter(`---\nticket: T-1\ntitle: t\nbase: main\n${text}\n---\n`)!;
  assert.equal(taskAgreedFiles(fields('agreed_files: 40')), 40);
  assert.equal(taskAgreedFiles(fields('agreed_files: "40"  # the user agreed')), 40);
  assert.equal(taskAgreedFiles(fields('agreed_files: 1')), 1);
  assert.equal(taskAgreedFiles(fields('agreed_files: 100000')), 100_000);
  for (const other of ['agreed_files: 0', 'agreed_files: -1', 'agreed_files: 1.5', 'agreed_files: x', 'agreed_files: 100001', 'agreed_files: 4e1', 'agreed_files: 0x28', 'agreed_files: 040', 'agreed_files:', 'size: small']) {
    assert.equal(taskAgreedFiles(fields(other)), undefined, other);
  }
});

test('taskSlice (SF-220) reads part_of, slice N/M and kind; absent keys leave kind change and no problems', () => {
  const fields = (text: string) => parseFrontMatter(`---\nticket: T-1\ntitle: t\nbase: main\nsize: small\n${text}\n---\n`)!;
  assert.deepEqual(taskSlice(fields('part_of: SF-210\nslice: 3/5\nkind: "switch"  # the flag')), { part_of: 'SF-210', slice: { n: 3, of: 5 }, kind: 'switch', problems: [] });
  for (const kind of ['mechanical', 'preparation', 'change', 'switch', 'cleanup'] as const) {
    assert.equal(taskSlice(fields(`kind: ${kind}`)).kind, kind);
  }
  assert.deepEqual(taskSlice(fields('scope: [a]')), { kind: 'change', problems: [] });
  // An empty value counts as absent.
  assert.deepEqual(taskSlice(fields('part_of:\nslice: ""\nkind:')), { kind: 'change', problems: [] });
  assert.deepEqual(taskSlice(fields('slice: 1/1')).slice, { n: 1, of: 1 });
  assert.deepEqual(taskSlice(fields('slice: 20/20')).slice, { n: 20, of: 20 });
  // Any run of digits, the bounds checked on the numbers.
  assert.deepEqual(taskSlice(fields('slice: 001/001')), { slice: { n: 1, of: 1 }, kind: 'change', problems: [] });
  assert.deepEqual(taskSlice(fields('slice: 01/003')).slice, { n: 1, of: 3 });
  assert.deepEqual(taskSlice(fields('slice: 2/0020')).slice, { n: 2, of: 20 });
});

test('taskSlice (SF-220) ignores a malformed slice, an unknown kind or a part_of that is no ticket name, with one problem line each', () => {
  const fields = (text: string) => parseFrontMatter(`---\nticket: T-1\ntitle: t\nbase: main\n${text}\n---\n`)!;
  for (const slice of ['0/3', '4/3', '1/21', '21/21', '1 / 3', '1/', '3', 'a/b', '-1/3', '1.5/3', '00/3', '1/021', `1/${'9'.repeat(400)}`]) {
    assert.deepEqual(taskSlice(fields(`slice: ${slice}`)), { kind: 'change', problems: [`slice: "${slice}" is not valid; it is ignored.`] }, slice);
  }
  assert.deepEqual(taskSlice(fields('kind: refactor')), { kind: 'change', problems: ['kind: "refactor" is not valid; it is ignored.'] });
  assert.deepEqual(taskSlice(fields('kind: Change')).problems, ['kind: "Change" is not valid; it is ignored.']);
  assert.deepEqual(taskSlice(fields('part_of: ../x\nslice: 9/2\nkind: mechanical')), {
    kind: 'mechanical', problems: ['part_of: "../x" is not valid; it is ignored.', 'slice: "9/2" is not valid; it is ignored.'],
  });
});

test('landsAfter (SF-084) reads lands_after: in the list forms of may_touch; a ticket of another workspace is <workspace>/<ticket>', () => {
  const fields = (text: string) => parseFrontMatter(`---\nticket: T-1\ntitle: t\nbase: main\n${text}\n---\n`)!;
  assert.deepEqual(landsAfter(fields('lands_after: [SF-078, web/W-2]'), 'app'), [{ workspace: 'app', ticket: 'SF-078' }, { workspace: 'web', ticket: 'W-2' }]);
  assert.deepEqual(landsAfter(fields('lands_after: SF-078 "SF-079"  # both first'), 'app'), [{ workspace: 'app', ticket: 'SF-078' }, { workspace: 'app', ticket: 'SF-079' }]);
  assert.deepEqual(landsAfter(fields('scope: [src/**]'), 'app'), []);
  assert.deepEqual(landsAfter(fields('lands_after: []'), 'app'), []);
  // Duplicates once; names that are no ticket or workspace (paths, empty parts) are dropped.
  assert.deepEqual(landsAfter(fields('lands_after: [A-1, app/A-1, A-1, ../x, Web/W-1, a/b/c, /A-2, web/, .hidden]'), 'app'), [{ workspace: 'app', ticket: 'A-1' }]);
});

// The front matter of a Task with text in it, its lines ended by eol.
const frontOf = (text: string, eol = '\n') => parseFrontMatter(`---\nticket: T-1\n${text}\n---\n- after\n`.replaceAll('\n', eol))!;

test('a list on separate lines (SF-537) gives the entries of the one-line form in scope, may_touch and lands_after', () => {
  const readers: [string, (fields: Map<string, string>) => unknown][] = [
    ['scope', taskScope], ['may_touch', mayTouch], ['lands_after', (fields) => landsAfter(fields, 'app')],
  ];
  const lists: [string, string][] = [
    ['indented', '\n  - web/a-1\n  - b-2'],
    ['not indented', '\n- web/a-1\n- b-2'],
    ['indented with tabs, more space after the dash and at the end', '\n\t-\tweb/a-1  \n\t-   b-2\t'],
    ['white space after the key', '   \n  - web/a-1\n  - b-2'],
    ['quotes', '\n  - "web/a-1"\n  - \'b-2\''],
    ['a comment after an item', '\n  - web/a-1 # first\n  - "b-2"  # second'],
    ['a comment after the key', '  # the entries\n  - web/a-1\n  - b-2'],
    ['blank and comment lines', '\n\n  # first\n  - web/a-1\n\n  \n# second\n    # third\n  - b-2\n'],
    ['items with nothing in them', '\n  -\n  - web/a-1\n  - \n  - # none\n  - ""\n  - b-2'],
  ];
  for (const [key, read] of readers) {
    const oneLine = read(frontOf(`${key}: [web/a-1, b-2]`));
    assert.equal((oneLine as unknown[]).length, 2);
    for (const [name, list] of lists) {
      for (const eol of ['\n', '\r\n']) {
        const fields = frontOf(`${key}:${list}`, eol);
        assert.deepEqual(read(fields), oneLine, `${key}, ${name}, ${JSON.stringify(eol)}`);
        assert.equal(fields.get(key), '[web/a-1, b-2]', name);
      }
    }
  }
  // An entry with a space or a comma in it is split, as on one line.
  assert.deepEqual(taskScope(frontOf('scope:\n  - a b\n  - c, d')), ['a', 'b', 'c', 'd']);
  // The brackets of a path stay its own.
  assert.deepEqual(taskScope(frontOf('scope:\n  - [id].ts\n  - pages/[slug]')), ['[id].ts', 'pages/[slug]']);
});

test('a list on separate lines (SF-537) ends at the next key, at any other line and at the closing ---', () => {
  const next = frontOf('scope:\n  - a\n  - b\nmay_touch:\n- c\nlands_after: [A-1]\nsize: small');
  assert.deepEqual([taskScope(next), mayTouch(next), landsAfter(next, 'app'), taskSize(next)], [['a', 'b'], ['c'], [{ workspace: 'app', ticket: 'A-1' }], 'small']);
  assert.deepEqual(frontOf('scope:\n  - a'), new Map([['ticket', 'T-1'], ['scope', '[a]']]));
  for (const other of ['words', '-b', '--- ', '  nested: x', '* b']) {
    assert.deepEqual(frontOf(`scope:\n  - a\n${other}\n  - c\nsize: small`), new Map([['ticket', 'T-1'], ['scope', '[a]'], ['size', 'small']]), other);
  }
});

test('a key without a list on separate lines (SF-537) reads as before: a value on its line stays, no item leaves it empty', () => {
  for (const none of ['scope:', 'scope:  # none yet', 'scope:\n  -\n  - # none\n- ""', 'scope:\nsize: small\n- a']) {
    const fields = frontOf(none);
    assert.equal(fields.get('scope'), '', none);
    assert.equal(taskScope(fields), undefined, none);
  }
  assert.deepEqual(taskScope(frontOf('scope: [a]\n- b')), ['a']);
  assert.deepEqual(taskScope(frontOf('scope: a  # one\n  - b')), ['a']);
  for (const empty of ['[]', '""']) {
    assert.equal(taskScope(frontOf(`scope: ${empty}\n  - b`)), undefined, empty);
  }
  // A key of one value gets the list's text, judged as that text on its line.
  assert.equal(frontOf('base:\n  - main').get('base'), frontOf('base: [main]').get('base'));
  assert.equal(taskReview(frontOf('review:\n  - codex')), undefined);
});

const isCode = (code: string) => (error: unknown): boolean => error instanceof FactoryError && error.code === code;

test('writeTask with expectedSha256 (SF-081): the version read is replaced; a stale one is refused with task_changed and nothing is written', async () => {
  const workspace = await newWorkspace('expected');
  const path = join(workspace.workCheckout, '.software-factory', 'PROJ-1.md');
  await assert.rejects(writeTask(workspace, 'PROJ-1', VALID, jobs, { expectedSha256: taskSha256(VALID) }), isCode('task_not_found'));
  await writeTask(workspace, 'PROJ-1', VALID, jobs);
  const edited = `${VALID}\nEdited.\n`;
  const recorded: string[] = [];
  const result = await writeTask(workspace, 'PROJ-1', edited, jobs, { expectedSha256: taskSha256(VALID), record: async (sha) => void recorded.push(sha) });
  assert.equal(await readFile(path, 'utf8'), edited);
  assert.deepEqual(recorded, [taskSha256(edited)]);
  assert.equal(result.sha256, taskSha256(edited));

  // The page still holds VALID's sha256: the file is another version now.
  await assert.rejects(writeTask(workspace, 'PROJ-1', `${VALID}\nMine.\n`, jobs, { expectedSha256: taskSha256(VALID), record: async (sha) => void recorded.push(sha) }), isCode('task_changed'));
  assert.equal(await readFile(path, 'utf8'), edited);
  assert.equal(recorded.length, 1);
});

test('writeTask with preserveFrontMatter: the saved front matter stays byte for byte (CRLF, comments, a Jira estimate) before the incoming body; a stale sha256, a missing file and a text without front matter are refused; withFrontMatterOf', async () => {
  const workspace = await newWorkspace('preserve');
  const path = join(workspace.workCheckout, '.software-factory', 'PROJ-1.md');
  const front = '---\r\nticket: PROJ-1\r\ntitle: "Export: CSV"   # kept\r\nbase: master\r\n# Jira estimate PROJ-1: 3\r\npoints: 3\r\n---\r\n';
  const saved = `${front}\r\n# PROJ-1: Export as CSV\r\n\r\nOld body.\r\n`;
  // No file yet: nothing to keep.
  await assert.rejects(writeTask(workspace, 'PROJ-1', VALID, jobs, { preserveFrontMatter: true }), isCode('task_not_found'));
  await writeTask(workspace, 'PROJ-1', saved, jobs);
  // The model's text has an LF front matter of its own, another title and no estimate: the saved one is kept.
  const incoming = '---\nticket: PROJ-1\ntitle: Something else\nbase: main\n---\n\n# PROJ-1: Export as CSV\n\nNew body.\n';
  const recorded: string[] = [];
  const result = await writeTask(workspace, 'PROJ-1', incoming, jobs, { preserveFrontMatter: true, expectedSha256: taskSha256(saved), record: async (sha) => void recorded.push(sha) });
  const expected = `${front}\n# PROJ-1: Export as CSV\n\nNew body.\n`;
  assert.equal(await readFile(path, 'utf8'), expected);
  assert.equal(result.sha256, taskSha256(expected));
  assert.deepEqual(recorded, [taskSha256(expected)]);
  assert.equal(withFrontMatterOf(incoming, saved), expected);
  // A stale sha256: task_changed, nothing written, nothing recorded.
  await assert.rejects(writeTask(workspace, 'PROJ-1', incoming, jobs, { preserveFrontMatter: true, expectedSha256: taskSha256(saved), record: async (sha) => void recorded.push(sha) }), isCode('task_changed'));
  assert.equal(await readFile(path, 'utf8'), expected);
  assert.equal(recorded.length, 1);
  // An incoming text without a front matter, or a saved one without: invalid_content.
  await assert.rejects(writeTask(workspace, 'PROJ-1', 'Just a body.\n', jobs, { preserveFrontMatter: true }), isCode('invalid_content'));
  assert.throws(() => withFrontMatterOf(incoming, 'no front matter\n'), isCode('invalid_content'));
  // A front matter that ends the text (no line end after its ---) is kept as it is too.
  assert.equal(withFrontMatterOf('---\nticket: X\n---\nBody\n', '---\nticket: PROJ-1\n---'), '---\nticket: PROJ-1\n---Body\n');
  // The written text is still checked as any: a kept front matter of another ticket is invalid_content.
  await writeFile(path, saved.replace('ticket: PROJ-1', 'ticket: PROJ-2'));
  await assert.rejects(writeTask(workspace, 'PROJ-1', incoming, jobs, { preserveFrontMatter: true }), isCode('invalid_content'));
});

test('writeTask (SF-081): two concurrent saves from the same version: one wins, the other gets task_changed', async () => {
  const workspace = await newWorkspace('concurrent');
  await writeTask(workspace, 'PROJ-1', VALID, jobs);
  const expectedSha256 = taskSha256(VALID);
  const results = await Promise.allSettled([
    writeTask(workspace, 'PROJ-1', `${VALID}\nA\n`, jobs, { expectedSha256 }),
    writeTask(workspace, 'PROJ-1', `${VALID}\nB\n`, jobs, { expectedSha256 }),
  ]);
  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected']);
  assert.ok(isCode('task_changed')((results[1] as PromiseRejectedResult).reason));
  assert.equal(await readFile(join(workspace.workCheckout, '.software-factory', 'PROJ-1.md'), 'utf8'), `${VALID}\nA\n`);
});

test('writeTask and appendFix (SF-081) record the sha256 of the text written; a failing record does not fail the write', async () => {
  const workspace = await newWorkspace('record');
  const recorded: string[] = [];
  await writeTask(workspace, 'PROJ-1', VALID, jobs, { record: async () => { throw new Error('disk full'); } });
  const { text } = await appendFix(workspace, new JobStore(join(temp, 'record-state')), fixJob(), { fix: 1, content: '1. [R1, major] Fix it.', stage: FIX_STAGE, record: async (sha) => void recorded.push(sha) });
  assert.equal(text, `${VALID}\n\n## Fix 1\n\n1. [R1, major] Fix it.\n`);
  assert.deepEqual(recorded, [taskSha256(text)]);
  assert.equal(await readFile(join(workspace.workCheckout, '.software-factory', 'PROJ-1.md'), 'utf8'), text);
  // A refused write records nothing.
  await assert.rejects(writeTask(workspace, 'PROJ-1', 'no front matter', jobs, { record: async (sha) => void recorded.push(sha) }), isCode('invalid_content'));
  assert.equal(recorded.length, 1);
});

test('writeTask (SF-064): every image reference into the ticket\'s folder must name an attachment; code blocks, other targets and appendFix are not checked', async () => {
  const workspace = await newWorkspace('refs');
  const head = '---\nticket: PROJ-1\ntitle: T\nbase: master\n---\n\n';
  await writeTask(workspace, 'PROJ-1', `${head}No image yet.\n`, jobs);
  const missing = `${head}![the login](PROJ-1/1.png) and ![b](PROJ-1/2.png) and ![a](PROJ-1/1.png)\n`;
  await assert.rejects(writeTask(workspace, 'PROJ-1', missing, jobs), (error: unknown) => {
    assert.ok(error instanceof FactoryError && error.code === 'attachment_missing', String(error));
    assert.match(error.message, /images PROJ-1 does not have: 1\.png, 2\.png\./);
    return true;
  });
  assert.equal(await readFile(join(workspace.workCheckout, '.software-factory', 'PROJ-1.md'), 'utf8'), `${head}No image yet.\n`);

  // With the image in the folder the reference passes; one inside a fenced code block, another
  // ticket's, an URL and "./" are not attachments of this ticket.
  await mkdir(join(workspace.workCheckout, '.software-factory', 'PROJ-1'));
  await writeFile(join(workspace.workCheckout, '.software-factory', 'PROJ-1', '1.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const ok = `${head}![the login](PROJ-1/1.png)\n\n\`\`\`md\n![example](PROJ-1/9.png)\n\`\`\`\n\n![x](PROJ-2/1.png) ![y](https://example.com/a.png) ![z](./PROJ-1/9.png)\n`;
  assert.equal((await writeTask(workspace, 'PROJ-1', ok, jobs)).status, 'replaced');
  // A file of the right name that is not the image its name says is no attachment.
  await writeFile(join(workspace.workCheckout, '.software-factory', 'PROJ-1', '3.png'), 'text');
  await assert.rejects(writeTask(workspace, 'PROJ-1', `${ok}![t](PROJ-1/3.png)\n`, jobs), (error: unknown) => error instanceof FactoryError && error.code === 'attachment_missing');
  // appendFix is not checked.
  assert.match((await appendFix(workspace, new JobStore(join(temp, 'refs-state')), fixJob(), { fix: 1, content: '![gone](PROJ-1/7.png)', stage: FIX_STAGE })).text, /## Fix 1\n\n!\[gone\]\(PROJ-1\/7\.png\)/);
});

// SF-130: whether a Task needs a plan check, and why.
const taskWith = (front: string, body = 'Small change.'): string => `---\nticket: PROJ-1\ntitle: T\nbase: main\n${front}---\n\n# PROJ-1: T\n\n${body}\n`;
const SCOPE = 'scope: [src/a.ts, test/a.test.ts]\n';

test('checkNeed (SF-130): a small scoped Task is not needed, with its scope entries and words', () => {
  // ---, ticket:, PROJ-1, title:, T, base:, main, scope:, [src/a.ts,, test/a.test.ts], ---, #, PROJ-1:, T, Small, change.
  assert.deepEqual(checkNeed(taskWith(SCOPE), 'web'), { needed: false, reason: 'small: 2 scope entries, 16 words' });
  // Own-workspace lands_after, given bare or with its own workspace, does not count.
  assert.equal(checkNeed(taskWith(`${SCOPE}lands_after: [PROJ-0, web/PROJ-2]\n`), 'web').needed, false);
});

test('checkNeed (SF-130): each condition with its reason, the first match giving it', () => {
  assert.deepEqual(checkNeed(taskWith('check: required\n'), 'web'), { needed: true, reason: 'check: required' });
  // An unknown value counts as required.
  assert.deepEqual(checkNeed(taskWith(`check: maybe\n${SCOPE}`), 'web'), { needed: true, reason: 'check: required' });
  assert.deepEqual(checkNeed(taskWith(''), 'web'), { needed: true, reason: 'no scope' });
  assert.deepEqual(checkNeed(taskWith('scope: []\n'), 'web'), { needed: true, reason: 'no scope' });
  assert.deepEqual(checkNeed('no front matter at all', 'web'), { needed: true, reason: 'no scope' });
  const eleven = Array.from({ length: 11 }, (_, index) => `src/f${index}.ts`).join(', ');
  assert.deepEqual(checkNeed(taskWith(`scope: [${eleven}]\n`), 'web'), { needed: true, reason: 'scope has 11 entries' });
  const ten = Array.from({ length: 10 }, (_, index) => `src/f${index}.ts`).join(', ');
  assert.equal(checkNeed(taskWith(`scope: [${ten}]\n`), 'web').needed, false);
  assert.deepEqual(checkNeed(taskWith('scope: [src/**, README.md]\n'), 'web'), { needed: true, reason: 'scope has a glob' });
  assert.deepEqual(checkNeed(taskWith(`${SCOPE}lands_after: [PROJ-0, api/API-7]\n`), 'web'), { needed: true, reason: 'lands after api/API-7' });
  // The first match: more than 10 entries before a glob.
  assert.equal(checkNeed(taskWith(`scope: [${ten}, src/**]\n`), 'web').reason, 'scope has 11 entries');
});

test('checkNeed (SF-537) counts the entries of a scope written on separate lines', () => {
  const list = (count: number, last = '') => `scope:\n${Array.from({ length: count }, (_, index) => `  - src/f${index}.ts\n`).join('')}${last}`;
  assert.match(checkNeed(taskWith(list(10)), 'web').reason, /^small: 10 scope entries, /);
  assert.deepEqual(checkNeed(taskWith(list(11)), 'web'), { needed: true, reason: 'scope has 11 entries' });
  assert.deepEqual(checkNeed(taskWith(list(1, '  - src/**\n')), 'web'), { needed: true, reason: 'scope has a glob' });
});

test('checkNeed (SF-130): words are the whitespace-separated tokens of the whole file, front matter included', () => {
  const head = taskWith(SCOPE, '');
  const headWords = head.split(/\s+/).filter((word) => word !== '').length;
  const at = taskWith(SCOPE, Array.from({ length: 1200 - headWords }, () => 'word').join(' \n\t '));
  assert.equal(checkNeed(at, 'web').reason, 'small: 2 scope entries, 1200 words');
  const over = taskWith(SCOPE, Array.from({ length: 1201 - headWords }, () => 'word').join(' '));
  assert.deepEqual(checkNeed(over, 'web'), { needed: true, reason: '1201 words' });
});

test('checkNeed (SF-130): check: skip wins over every condition', () => {
  const big = Array.from({ length: 1300 }, () => 'word').join(' ');
  const eleven = Array.from({ length: 11 }, (_, index) => `src/f${index}/**`).join(', ');
  assert.deepEqual(checkNeed(taskWith(`check: skip\nscope: [${eleven}]\nlands_after: [api/API-7]\n`, big), 'web'), { needed: false, reason: 'check: skip' });
  assert.deepEqual(checkNeed(taskWith('check: skip\n'), 'web'), { needed: false, reason: 'check: skip' });
});

// ---------- Jira plans (src/jira-plan.ts) ----------

const SITE = 'example.atlassian.net';
const KEY = 'ABC-1';
const SOURCE = `https://${SITE}/browse/${KEY}`;
const jiraIssue = (request: string, raw?: number, title = 'Export the report') => {
  const points = raw === undefined ? undefined : jiraTaskPoints(raw);
  return { title, request, jira_points: raw === undefined ? null : { issue: KEY, raw, ...(points !== undefined ? { points } : {}) } };
};
const frontLines = (text: string): string[] => text.split('\n').slice(0, text.split('\n').indexOf('---', 1) + 1);
const sha = (value: unknown[]): string => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const revisionOf = (text: string): string => parseFrontMatter(text)!.get('jira_revision')!;
const isConflict = (error: unknown): boolean => error instanceof FactoryError && error.code === 'jira_plan_conflict' && error.message === JIRA_PLAN_CONFLICT;

// The engine state file of a workspace on the workflow engine, under the test's JobStore root.
async function onWorkflowEngine(workspace: string): Promise<void> {
  await mkdir(join(temp, 'state', 'workspace-engines'), { recursive: true });
  await writeFile(join(temp, 'state', 'workspace-engines', `${workspace}.json`), JSON.stringify({
    schema_version: 1, workspace, mode: 'workflow', revision: 1,
    history: [{ mode: 'workflow', revision: 1, at: '2026-12-12T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T09:00:00.000Z', 'C-2@2026-12-12T09:00:00.000Z'] }],
  }));
}

test('a Jira plan: the LF front matter in its order, the title JSON-quoted with every escape and read back as it is, the key without a title', () => {
  const text = renderJiraPlan(KEY, SITE, 'main', jiraIssue('Imported.\n', 4, '  A "quoted" \\back #tag line\tx\u0007 C#   '));
  const title = 'A ”quoted” ＼back ＃tag line x  C#';
  const lines = frontLines(text);
  assert.deepEqual(lines, ['---', `ticket: ${KEY}`, `title: ${JSON.stringify(title)}`, 'base: main', `jira_source: ${SOURCE}`, lines[5], lines[6], `# Jira estimate ${KEY}: 4`, 'points: 5', '---']);
  assert.match(lines[5]!, /^jira_revision: [0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(lines[6]!, /^jira_snapshot_sha256: [0-9a-f]{64}$/);
  assert.equal(text.includes('\r'), false);
  assert.equal(parseFrontMatter(text)!.get('title'), title);
  checkTaskContent(KEY, text);
  // The page's saved source: only one of the form https://<site>/browse/<key>.
  assert.equal(jiraSourceOf(text), SOURCE);
  for (const bad of ['javascript:alert(1)', 'http://example.atlassian.net/browse/ABC-1', `${SOURCE}/x`, '']) {
    assert.equal(jiraSourceOf(text.replace(`jira_source: ${SOURCE}`, `jira_source: ${bad}`)), null, bad);
  }
  assert.equal(jiraSourceOf(VALID), null);
  // A # that no whitespace precedes stays; quotes become ”; an empty or blank title is the key.
  assert.equal(parseFrontMatter(renderJiraPlan(KEY, SITE, 'main', jiraIssue('x\n', undefined, '#1 is "it"')))!.get('title'), '#1 is ”it”');
  for (const blank of ['', ' \u0000\t  ']) {
    assert.equal(jiraTitle(blank, KEY), KEY);
    assert.equal(parseFrontMatter(renderJiraPlan(KEY, SITE, 'main', jiraIssue('x\n', undefined, blank)))!.get('title'), KEY);
  }
  // Either snapshot delimiter in the title, also one a control character makes: its < as &lt;, read back as it is.
  const delimited = renderJiraPlan(KEY, SITE, 'main', jiraIssue('x\n', undefined, `${SNAPSHOT_OPEN} a ${SNAPSHOT_CLOSE} <!--\tsf:jira-snapshot -->`));
  assert.equal(parseFrontMatter(delimited)!.get('title'), '&lt;!-- sf:jira-snapshot --> a &lt;!-- /sf:jira-snapshot --> &lt;!-- sf:jira-snapshot -->');
  assert.equal(readJiraPlan(delimited, KEY)!.title, `title: ${JSON.stringify('&lt;!-- sf:jira-snapshot --> a &lt;!-- /sf:jira-snapshot --> &lt;!-- sf:jira-snapshot -->')}`);
  assert.equal(jiraTitle(SNAPSHOT_CLOSE, KEY), '&lt;!-- /sf:jira-snapshot -->');
  // Two renders of one issue differ by their revision alone (and the sha256 that binds it).
  const again = renderJiraPlan(KEY, SITE, 'main', jiraIssue('Imported.\n', 4, '  A "quoted" \\back #tag line\tx\u0007 C#   '));
  assert.notEqual(revisionOf(again), revisionOf(text));
});

test('a Jira plan: the snapshot block after a blank line, each delimiter escaped, draft markers and Fix headings defused, attachment images escaped outside fenced code only; the sha256 of exactly the managed data; split advice outside it', () => {
  const request = [
    `${SNAPSHOT_OPEN} and ${SNAPSHOT_CLOSE}`, '  ## Status: waiting for the Context owner', '## Status: draft', '## Fix 3: again', '## Fixes',
    `![shot](${KEY}/shot.png) and ![other](OTHER-1/a.png) and ![x](${KEY}/sub/a.png)`, '```', `![fenced](${KEY}/f.png)`, '```', '',
  ].join('\n');
  const text = renderJiraPlan(KEY, SITE, 'main', jiraIssue(request));
  const body = text.slice(text.indexOf('\n---\n') + 5);
  const block = [
    SNAPSHOT_OPEN, '&lt;!-- sf:jira-snapshot --> and &lt;!-- /sf:jira-snapshot -->', '  &#35;# Status: waiting for the Context owner', '&#35;# Status: draft', '&#35;# Fix 3: again', '## Fixes',
    `&#33;[shot](${KEY}/shot.png) and ![other](OTHER-1/a.png) and ![x](${KEY}/sub/a.png)`, '```', `![fenced](${KEY}/f.png)`, '```', SNAPSHOT_CLOSE, '',
  ].join('\n');
  assert.equal(body, `\n${block}`);
  assert.equal(isDraft(text), false);
  assert.deepEqual(attachmentReferences(KEY, text), []);
  // The hash input: source, revision, the literal title line, the block through its closing LF, no estimate, no points.
  const fields = parseFrontMatter(text)!;
  assert.equal(fields.get('jira_snapshot_sha256'), sha([SOURCE, fields.get('jira_revision'), 'title: "Export the report"', block, null, null]));
  assert.equal(readJiraPlan(text, KEY)!.sha256, fields.get('jira_snapshot_sha256'));
  // Within the scale the estimate and its points are hashed; above it the estimate alone, the advice after the block, unhashed.
  const small = renderJiraPlan(KEY, SITE, 'main', jiraIssue('Imported.\n', 2.5));
  const smallBlock = `${SNAPSHOT_OPEN}\nImported.\n${SNAPSHOT_CLOSE}\n`;
  assert.equal(parseFrontMatter(small)!.get('jira_snapshot_sha256'), sha([SOURCE, revisionOf(small), 'title: "Export the report"', smallBlock, `# Jira estimate ${KEY}: 2.5`, 'points: 3']));
  const big = renderJiraPlan(KEY, SITE, 'main', jiraIssue('Imported.\n', 21));
  assert.ok(big.endsWith(`\n\n${smallBlock}\n${splitAdvice(21)}\n`), big);
  assert.equal(parseFrontMatter(big)!.has('points'), false);
  assert.equal(parseFrontMatter(big)!.get('jira_snapshot_sha256'), sha([SOURCE, revisionOf(big), 'title: "Export the report"', smallBlock, `# Jira estimate ${KEY}: 21`, null]));
  assert.equal(readJiraPlan(big.replace(splitAdvice(21), 'My own words.'), KEY)!.sha256, parseFrontMatter(big)!.get('jira_snapshot_sha256'));
});

test('the Jira guard: Save, write_task and the plan revision refuse an added, missing, repeated or altered managed field on both engines, before carriedEstimate; local notes, other front matter and attachments stay editable; Create never replaces a file', async () => {
  for (const engine of ['classic', 'workflow'] as const) {
    const workspace = await newWorkspace(`jira-guard-${engine}`);
    if (engine === 'workflow') {
      await onWorkflowEngine(workspace.name);
    }
    const text = renderJiraPlan(KEY, SITE, 'main', jiraIssue('Imported.\n', 4));
    assert.equal((await writeTask(workspace, KEY, text, jobs, { createOnly: true, refreshJira: true })).status, 'created');
    await assert.rejects(writeTask(workspace, KEY, text, jobs, { createOnly: true, refreshJira: true }), (error: unknown) => error instanceof FactoryError && error.code === 'ticket_exists');
    const path = join(workspace.workCheckout, '.software-factory', `${KEY}.md`);
    const edits = [
      text.replace('title: "Export the report"', 'title: "Mine"'), text.replace('points: 5\n', ''), text.replace('points: 5\n', 'points: 8\n'),
      text.replace('points: 5\n', 'points: 5\npoints: 5\n'), text.replace(`# Jira estimate ${KEY}: 4\n`, ''), text.replace(`# Jira estimate ${KEY}: 4\n`, `# Jira estimate ${KEY}: 4\n# Jira estimate ${KEY}: 4\n`),
      text.replace('Imported.', 'Imported!'), text.replace(`${SNAPSHOT_CLOSE}\n`, ''), text.replace(`${SNAPSHOT_CLOSE}\n`, `${SNAPSHOT_CLOSE}\n${SNAPSHOT_CLOSE}\n`),
      text.replace(/jira_revision: .*\n/, ''), text.replace(/jira_snapshot_sha256: .*\n/, 'jira_snapshot_sha256: 0000\n'), text.replace('base: main\n', `base: main\njira_source: ${SOURCE}\n`),
      text.replace(`${SNAPSHOT_OPEN}\n`, ''), text.replace(/\n$/, '\r\n'),
    ];
    for (const edit of edits) {
      assert.notEqual(edit, text);
      await assert.rejects(writeTask(workspace, KEY, edit, jobs), isConflict, `${engine}: ${edit}`);
    }
    // The plan revision's write: the saved front matter kept, a changed snapshot refused.
    await assert.rejects(writeTask(workspace, KEY, text.replace('Imported.', 'Revised.'), jobs, { preserveFrontMatter: true }), isConflict);
    assert.equal(await readFile(path, 'utf8'), text);
    // A snapshot altered outside the writer, its metadata intact: every write is refused, the earlier intact text too, until the file is restored.
    for (const corrupt of [text.replace('Imported.', 'Altered by hand.'), text.replace('points: 5\n', 'points: 8\n'), text.replace(`${SNAPSHOT_CLOSE}\n`, '')]) {
      await writeFile(path, corrupt);
      await assert.rejects(writeTask(workspace, KEY, text, jobs), isConflict, `${engine}: ${corrupt}`);
      await assert.rejects(writeTask(workspace, KEY, text, jobs, { preserveFrontMatter: true }), isConflict, `${engine}: ${corrupt}`);
      assert.equal(await readFile(path, 'utf8'), corrupt);
    }
    await writeFile(path, text);
    // Local edits: another front matter key and a note after the block; the revision may edit the note.
    const local = `${text.replace('base: main\n', 'base: main\nscope: [src/a.ts]\n')}\n## Notes\n\nMy note.\n`;
    assert.equal((await writeTask(workspace, KEY, local, jobs)).status, 'replaced');
    const revised = local.replace('My note.', 'My revised note.');
    assert.equal((await writeTaskWithText(workspace, KEY, revised.replace(/^---[\s\S]*?\n---\n/, '---\nticket: ABC-1\ntitle: x\nbase: y\n---\n'), jobs, { preserveFrontMatter: true })).text, revised);
    // A planner Task cannot gain managed data.
    const planner = '---\nticket: P-1\ntitle: Plan\nbase: main\n---\n\nThe plan.\n';
    await writeTask(workspace, 'P-1', planner, jobs);
    for (const added of [planner.replace('base: main\n', `base: main\njira_source: ${SOURCE}\n`), planner.replace('base: main\n', 'base: main\njira_revision: x\n'), `${planner}${SNAPSHOT_OPEN}\n`]) {
      await assert.rejects(writeTask(workspace, 'P-1', added, jobs), isConflict, added);
    }
  }
});

test('points approval on a Jira plan: local points over an estimate above 13 are written and stay outside the hash; a points line over the estimate\'s own is refused', async () => {
  const workspace = await newWorkspace('jira-points-approval');
  await onWorkflowEngine(workspace.name);
  const big = renderJiraPlan(KEY, SITE, 'main', jiraIssue('Imported.\n', 21));
  await writeTask(workspace, KEY, big, jobs, { createOnly: true, refreshJira: true });
  const approved = withPointsLine(big, 13);
  assert.equal((await writeTask(workspace, KEY, approved, jobs)).status, 'replaced');
  assert.equal(readJiraPlan(approved, KEY)!.points, null);
  const other = await newWorkspace('jira-points-owned');
  const small = renderJiraPlan(KEY, SITE, 'main', jiraIssue('Imported.\n', 4));
  await writeTask(other, KEY, small, jobs, { createOnly: true, refreshJira: true });
  await assert.rejects(writeTask(other, KEY, withPointsLine(small, 8), jobs), isConflict);
});

test('Refresh of a Jira plan: equal data and advice keep the text; a change gets a new revision and keeps every local byte; estimate transitions with split advice; A to B to A is a new revision', () => {
  const first = renderJiraPlan(KEY, SITE, 'main', jiraIssue('One.\n'));
  assert.equal(refreshedJiraPlan(first, KEY, jiraIssue('One.\n')), first);
  // Local points, another key and a note: local points survive while no estimate is given.
  const local = `${first.replace('base: main\n', 'base: main\npoints: 3\nscope: [src/a.ts]\n')}\nMy note.\n`;
  assert.equal(readJiraPlan(local, KEY)!.points, null);
  const two = refreshedJiraPlan(local, KEY, jiraIssue('Two.\n', undefined, 'New title'));
  assert.notEqual(revisionOf(two), revisionOf(local));
  assert.deepEqual(frontLines(two).filter((line) => !/^jira_(revision|snapshot)/.test(line)), ['---', `ticket: ${KEY}`, 'title: "New title"', 'base: main', 'points: 3', 'scope: [src/a.ts]', `jira_source: ${SOURCE}`, '---']);
  assert.ok(two.endsWith(`${SNAPSHOT_OPEN}\nTwo.\n${SNAPSHOT_CLOSE}\n\nMy note.\n`), two);
  // A new estimate supersedes the local points.
  const four = refreshedJiraPlan(two, KEY, jiraIssue('Two.\n', 4, 'New title'));
  assert.deepEqual(frontLines(four).filter((line) => /^points:|^# Jira/.test(line)), [`# Jira estimate ${KEY}: 4`, 'points: 5']);
  // Above 13: the points go, the advice follows the block.
  const big = refreshedJiraPlan(four, KEY, jiraIssue('Two.\n', 21, 'New title'));
  assert.deepEqual(frontLines(big).filter((line) => /^points:|^# Jira/.test(line)), [`# Jira estimate ${KEY}: 21`]);
  assert.ok(big.endsWith(`${SNAPSHOT_CLOSE}\n\n${splitAdvice(21)}\n\nMy note.\n`), big);
  assert.equal(refreshedJiraPlan(big, KEY, jiraIssue('Two.\n', 21, 'New title')), big);
  // The same estimate above 13 owns no points: local points approved over it survive a changed issue text.
  const approved = withPointsLine(big, 13);
  const described = refreshedJiraPlan(approved, KEY, jiraIssue('Three.\n', 21, 'New title'));
  assert.notEqual(revisionOf(described), revisionOf(approved));
  assert.deepEqual(frontLines(described).filter((line) => /^points:|^# Jira/.test(line)), frontLines(approved).filter((line) => /^points:|^# Jira/.test(line)));
  assert.ok(/^points: 13$/m.test(described) && described.endsWith(`${SNAPSHOT_OPEN}\nThree.\n${SNAPSHOT_CLOSE}\n\n${splitAdvice(21)}\n\nMy note.\n`), described);
  assert.equal(readJiraPlan(described, KEY)!.points, null);
  const eight = refreshedJiraPlan(described, KEY, jiraIssue('Three.\n', 8, 'New title'));
  assert.deepEqual(frontLines(eight).filter((line) => /^points:|^# Jira/.test(line)), [`# Jira estimate ${KEY}: 8`, 'points: 8']);
  assert.ok(eight.endsWith(`${SNAPSHOT_CLOSE}\n\nMy note.\n`), eight);
  // A changed estimate supersedes the local points and regenerates the advice; a vanished one takes the estimate and the advice away.
  const bigger = refreshedJiraPlan(described, KEY, jiraIssue('Two.\n', 30, 'New title'));
  assert.deepEqual(frontLines(bigger).filter((line) => /^points:|^# Jira/.test(line)), [`# Jira estimate ${KEY}: 30`]);
  assert.ok(bigger.endsWith(`${SNAPSHOT_CLOSE}\n\n${splitAdvice(30)}\n\nMy note.\n`) && !bigger.includes(splitAdvice(21)), bigger);
  const none = refreshedJiraPlan(bigger, KEY, jiraIssue('Two.\n', undefined, 'New title'));
  assert.equal(/^# Jira estimate|^points:/m.test(none), false);
  assert.ok(none.endsWith(`${SNAPSHOT_CLOSE}\n\nMy note.\n`), none);
  // Every refreshed text is an intact plan.
  for (const text of [two, four, big, described, eight, bigger, none]) {
    assert.equal(readJiraPlan(text, KEY)!.source, SOURCE);
  }
  // A to B to A: the content of A again, under a new revision and sha256.
  const back = refreshedJiraPlan(refreshedJiraPlan(first, KEY, jiraIssue('B.\n')), KEY, jiraIssue('One.\n'));
  assert.notEqual(revisionOf(back), revisionOf(first));
  assert.notEqual(taskSha256(back), taskSha256(first));
  // No saved source, or one altered: refused.
  assert.throws(() => refreshedJiraPlan(VALID.replace(/PROJ-1/g, KEY), KEY, jiraIssue('x\n')), (error: unknown) => error instanceof FactoryError && error.code === 'jira_plan_missing' && error.message === 'This Task has no saved Jira source.');
  assert.throws(() => refreshedJiraPlan(first.replace('One.', 'Mine.'), KEY, jiraIssue('x\n')), isConflict);
});
