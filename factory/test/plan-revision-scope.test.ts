// The two operations of a targeted plan revision on scope: (src/plan-revision-scope.ts), through
// runRevision with a fake runCodex over a real repository: what a finding names, what can be added and
// removed, sensitive files, the bytes of the front matter, the forms of the line that stay closed, and
// what the prompt offers. The findings about scope: are the factory's own where it makes them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import type { CodexTask, runCodex } from '../src/gate.js';
import type { RevisionAnswer } from '../src/plan-revision-targeted.js';
import { prepareRevision, type RevisionTarget } from '../src/plan-revision.js';
import type { Workspace } from '../src/registry.js';
import { SENSITIVE_PATHS } from '../src/rules.js';
import type { CheckRecord } from '../src/task-check.js';
import { type CodexCheckSettings, type RevisionCheckout, type RevisionFinding, type RevisionOutcome, runRevision } from '../src/task-check-codex.js';
import { type CheckFinding, type CheckOutput, scopeFindings } from '../src/task-check-output.js';
import { TASK_DIR } from '../src/task-file.js';
import type { LastWord } from '../src/ticket-history.js';

let temp: string;
let repo: string;
let commit: string;
const git = (...args: string[]): string => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).trim();

before(async () => {
  temp = await realpath(await mkdtemp(join(process.env.TMPDIR ?? '/tmp', 'sf-plan-scope-')));
  // The wrapper reads the Claude settings of the home, and the checkouts are made in the temporary
  // folder: both are this file's own.
  process.env.HOME = join(temp, 'home');
  process.env.TMPDIR = join(temp, 'tmp');
  repo = join(temp, 'work', 'repo');
  for (const path of [process.env.HOME, process.env.TMPDIR, ...['src/deep', 'lib/src', '.github/workflows', 'conf', TASK_DIR].map((name) => join(repo, name))]) {
    await mkdir(path, { recursive: true });
  }
  for (const name of ['src/a.ts', 'src/old.ts', 'src/deep/c.ts', 'lib/src/b.ts', 'lib/x+y@1.ts', '.github/workflows/build.yml', 'conf/app.yml', 'package.json', 'README.md']) {
    await writeFile(join(repo, name), `${name}\n`);
  }
  await symlink('lib', join(repo, 'linked'));
  await symlink('src/a.ts', join(repo, 'a-link'));
  await symlink('/etc/hostname', join(repo, 'src', 'outside'));
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'initial');
  // A submodule: an entry of the commit whose object the repository lacks.
  git('update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},vendor/sub`);
  git('commit', '-q', '-m', 'submodule');
  commit = git('rev-parse', 'HEAD');
});
after(async () => {
  await rm(temp, { recursive: true, force: true });
});

const taskOf = (scope: string, extra = ''): string => `---\nticket: R-1\ntitle: Revise me\nbase: main\n${scope}\n${extra}---\n\n# R-1\n\nChange it.\n`;
const SCOPED = taskOf('scope: [src/a.ts, src/old.ts]');
const TOKENS = { input: 100, cached_input: 10, output: 20 };
type Files = CheckOutput['files'];
const creates = (...paths: string[]): Files => paths.map((path) => ({ path, action: 'create' as const }));
const about = (fields: Partial<CheckFinding>): CheckFinding => ({ kind: 'missing', severity: 'major', where: 'scope:', problem: 'A problem.', expected: 'Another plan.', ...fields });

interface Given {
  findings: readonly CheckFinding[];
  // The expected files of the check's main reader and of Codex beside it.
  files?: Files;
  codexFiles?: Files;
  add?: Array<{ findings: number[]; path: string }>;
  remove?: Array<{ findings: number[]; entry: string }>;
  // By the finding's place; fixed without a word.
  answers?: Array<Partial<RevisionAnswer>>;
  edits?: Array<{ findings: number[]; old: string; new: string }>;
  word?: LastWord;
  sensitive?: string[];
  prepare?: (target: RevisionTarget) => Promise<RevisionCheckout>;
}

async function revise(task: string, given: Given): Promise<{ outcome: RevisionOutcome; prompt: string }> {
  const workspace: Workspace = { name: 'app', readCheckout: repo, workCheckout: repo };
  const settings: CodexCheckSettings = { gate: { on: true, codexPath: join(temp, 'codex') }, model: 'gpt-x', timeoutMs: 900_000, maxTokens: 10_000, ...(given.sensitive === undefined ? {} : { sensitivePaths: given.sensitive }) };
  const findings: RevisionFinding[] = given.findings.map((finding) => ({ ...finding, checkers: ['claude'] }));
  const output = (files: Files): CheckOutput => ({ paraphrase: 'p', findings: [...given.findings], files, verdict: 'not_ready' });
  const record = { commit, output: output(given.files ?? []), ...(given.codexFiles === undefined ? {} : { codex: { status: 'checked', output: output(given.codexFiles) } }) } as unknown as CheckRecord;
  const answer = {
    edits: given.edits ?? [], scope_add: given.add ?? [], scope_remove: given.remove ?? [],
    answers: findings.map((_finding, index) => ({ finding: index + 1, result: 'fixed', reason: 'Done.', line: null, ...given.answers?.[index] })),
  };
  let prompt = '';
  const codex = (async <T>(asked: string, _options: unknown, codexTask: CodexTask<T>) => {
    prompt = asked;
    return { ...codexTask.parse(answer), tokens: TOKENS, startedAt: 'a', endedAt: 'b' };
  }) as unknown as typeof runCodex;
  const target = { workspace, ticket: 'R-1', task, textSha: '', record, findings, rounds: 0 };
  // The run makes one folder beside the checkout. Unless a test makes a checkout, it reads the repository itself.
  const own = async (): Promise<RevisionCheckout> => ({ root: repo, images: [], remove: () => rm(join(dirname(repo), 'codex'), { recursive: true, force: true }) });
  const outcome = await runRevision({
    ...target, targeted: true, lastWord: given.word ?? 'planner', stateDir: join(temp, 'state'), worktreeRoot: join(temp, 'worktrees'), configDir: join(temp, 'config'), sandbox: true, signal: new AbortController().signal,
    prepare: () => (given.prepare ?? own)(target),
  }, settings, { findBwrap: () => '/usr/bin/bwrap', runCodex: codex });
  return { outcome, prompt };
}

async function saved(task: string, given: Given): Promise<string> {
  const { outcome } = await revise(task, given);
  assert.ok(outcome.ok, JSON.stringify([outcome, given]));
  return outcome.task;
}
const SAID = 'The revision\'s answer cannot be used: ';
async function refused(task: string, given: Given): Promise<string> {
  const { outcome } = await revise(task, given);
  assert.ok(!outcome.ok, JSON.stringify([outcome, given]));
  assert.ok(outcome.kind === 'failed' && outcome.error.startsWith(SAID), outcome.error);
  return outcome.error.slice(SAID.length);
}
const adding = (path: string, ...findings: number[]): Given['add'] => [{ findings: findings.length === 0 ? [1] : findings, path }];
const removing = (entry: string, ...findings: number[]): Given['remove'] => [{ findings: findings.length === 0 ? [1] : findings, entry }];
const withLine = (line: string, task = SCOPED): string => task.replace(/^scope: .*$/m, line);

test('the factory\'s own finding of a missing file adds the expected file, at the end of the line; a whole path counts in each of the three fields, with a line number, brackets, quotation marks or a full stop around it', async () => {
  const files = creates('src/b.ts', 'src/a.ts', 'src/old.ts');
  const own = scopeFindings(SCOPED, files);
  assert.deepEqual(own.map((item) => item.problem), ['src/b.ts (create) is a file the change needs, and scope: does not name it.']);
  const added = withLine('scope: [src/a.ts, src/old.ts, src/b.ts]');
  assert.equal(await saved(SCOPED, { findings: own, files, add: adding('src/b.ts') }), added);
  for (const text of ['src/b.ts', 'See src/b.ts:12', '(src/b.ts:12-20).', 'Add “src/b.ts” to it', 'Add "src/b.ts", then go on', 'It misses src/b.ts.', 'It misses src/b.ts. Next', 'src/b.ts.\nNext', 'Not src/b.tsx but src/b.ts']) {
    for (const field of ['where', 'problem', 'expected'] as const) {
      assert.equal(await saved(SCOPED, { findings: [about({ [field]: text })], files, add: adding('src/b.ts') }), added, `${field}: ${text}`);
    }
  }
});

test('a name that is part of a longer path, another file\'s name or no exact path is refused', async () => {
  const files = creates('src/b.ts', 'github/workflows/build.yml');
  const near: Array<[path: string, text: string]> = [
    ...['lib/src/b.ts', 'src/b.tsx', 'src/b.ts.snap', 'src/b.ts._backup', 'src/b.ts.-old', 'src/b.ts..', 'src/b.ts/', '@src/b.ts', 'src/b.ts*', 'src/a.ts'].map((text): [string, string] => ['src/b.ts', `It misses ${text} here`]),
    ['github/workflows/build.yml', '.github/workflows/build.yml'],
  ];
  for (const [path, text] of near) {
    assert.equal(await refused(SCOPED, { findings: [about({ problem: text })], files, add: adding(path) }), `no finding of the addition of ${path} names that whole path.`, text);
  }
  for (const path of ['src/*.ts', 'src/**', '/src/b.ts', '../b.ts', 'src/../b.ts', './src/b.ts', 'src//b.ts', 'src/', '', 'src/b ts', 'src/b,ts', 'src/б.ts', 'src/b.ts\nother: x', '[src/b.ts]', 'src/b?.ts']) {
    assert.equal(await refused(SCOPED, { findings: [about({ problem: `Add ${path} to it` })], files: creates(path), add: adding(path) }), 'the path of scope_add 1 is no exact path inside the repository.', path);
  }
});

test('what can be added: a file of the repository that a finding of an own step names, a link as itself, and an absent expected file in ordinary directories; any other word, a directory, a submodule and a path behind a link are refused, expected or not', async () => {
  const step = (path: string): CheckFinding => about({ where: 'The style step', problem: `The change needs ${path} too.` });
  const plus = (path: string): string => withLine(`scope: [src/a.ts, src/old.ts, ${path}]`);
  for (const path of ['src/deep/c.ts', 'lib/x+y@1.ts', 'a-link', 'src/outside', 'README.md']) {
    assert.equal(await saved(SCOPED, { findings: [step(path)], add: adding(path) }), plus(path), path);
  }
  for (const path of ['src/new.ts', 'new/deep/er/file.ts', 'Makefile2']) {
    assert.equal(await refused(SCOPED, { findings: [step(path)], add: adding(path) }), `${path} is neither a file of the repository nor one that the check expects.`);
    assert.equal(await saved(SCOPED, { findings: [step(path)], files: creates(path), add: adding(path) }), plus(path));
    assert.equal(await saved(SCOPED, { findings: [step(path)], codexFiles: creates(path), add: adding(path) }), plus(path));
  }
  // The words of the factory's own finding.
  const [own] = scopeFindings(SCOPED, creates('src/new.ts'));
  const words = [...new Set(`${own!.where} ${own!.problem} ${own!.expected}`.split(/[^A-Za-z0-9._\-/@+]+/).filter((word) => word !== '' && !word.startsWith('src/new.ts')))];
  assert.ok(words.includes('scope') && words.includes('create') && words.length > 12, words.join(' '));
  for (const word of words) {
    assert.match(await refused(SCOPED, { findings: [own!], files: creates('src/new.ts'), add: adding(word) }), / is neither a file of the repository nor one that the check expects\.$|names that whole path\.$/, word);
  }
  for (const [path, fault] of [
    ['src', 'src is a directory.'], ['src/deep', 'src/deep is a directory.'], ['vendor/sub', 'vendor/sub is a directory.'],
    ['linked/src/b.ts', 'linked/src/b.ts stands behind a symbolic link, not in a directory of the repository.'],
    ['linked/new.ts', 'linked/new.ts stands behind a symbolic link, not in a directory of the repository.'],
    ['README.md/new.ts', 'README.md/new.ts stands behind a file or submodule, not in a directory of the repository.'],
    ['vendor/sub/new.ts', 'vendor/sub/new.ts stands behind a file or submodule, not in a directory of the repository.'],
  ] as const) {
    for (const files of [[], creates(path)]) {
      assert.equal(await refused(SCOPED, { findings: [step(path)], files, add: adding(path) }), fault);
    }
  }
});

test('the real checkout of a round: the commit of the check says what a file is, also for a link that the checkout lacks and a file that came later; without that commit an addition is refused', async () => {
  const finding = about({ problem: 'It misses src/outside and src/later.ts.' });
  assert.equal(await saved(SCOPED, { findings: [finding], add: adding('src/outside'), prepare: prepareRevision }), withLine('scope: [src/a.ts, src/old.ts, src/outside]'));
  await writeFile(join(repo, 'src', 'later.ts'), 'later\n');
  git('add', 'src/later.ts');
  git('commit', '-q', '-m', 'later');
  try {
    assert.equal(await refused(SCOPED, { findings: [finding], add: adding('src/later.ts'), prepare: prepareRevision }), 'src/later.ts is neither a file of the repository nor one that the check expects.');
  } finally {
    git('reset', '-q', '--hard', commit);
  }
  const known = commit;
  commit = 'c'.repeat(40);
  try {
    assert.equal(await refused(SCOPED, { findings: [finding], files: creates('src/later.ts'), add: adding('src/later.ts') }), 'Git could not say what stands at src/later.ts in the commit of the check.');
  } finally {
    commit = known;
  }
});

test('one operation answers two findings when one of them meets its rule, for an addition and a removal; when none does it is refused', async () => {
  const files = creates('src/b.ts', 'src/a.ts');
  const vague = about({ problem: 'The new module is not in scope:.' });
  assert.equal(await saved(SCOPED, { findings: [vague, about({ problem: 'Add src/b.ts.' })], files, add: adding('src/b.ts', 1, 2) }), withLine('scope: [src/a.ts, src/old.ts, src/b.ts]'));
  assert.equal(await refused(SCOPED, { findings: [vague, vague], files, add: adding('src/b.ts', 1, 2) }), 'no finding of the addition of src/b.ts names that whole path.');
  const unneeded = about({ kind: 'overreach', problem: 'src/old.ts does not change.' });
  assert.equal(await saved(SCOPED, { findings: [vague, unneeded], files, remove: removing('src/old.ts', 2, 1) }), withLine('scope: [src/a.ts]'));
  // One finding names the entry and another one is the overreach: neither meets the rule.
  assert.equal(await refused(SCOPED, { findings: [{ ...unneeded, kind: 'unclear' }, { ...vague, kind: 'overreach' }], files, remove: removing('src/old.ts', 1, 2) }), 'no overreach finding of the removal of src/old.ts names that whole entry.');
});

test('a path or an entry stands once in the two arrays together', async () => {
  const files = creates('src/b.ts');
  const findings = [about({ problem: 'Add src/b.ts, not src/old.ts.' }), about({ kind: 'overreach', problem: 'src/old.ts is not needed.' })];
  const twice = (name: string): string => `${name} stands more than once in scope_add and scope_remove.`;
  assert.equal(await refused(SCOPED, { findings, files, add: [...adding('src/b.ts')!, ...adding('src/b.ts', 2)!] }), twice('src/b.ts'));
  assert.equal(await refused(SCOPED, { findings, files, remove: [...removing('src/old.ts', 2)!, ...removing('src/old.ts', 1)!] }), twice('src/old.ts'));
  assert.equal(await refused(SCOPED, { findings, files, add: adding('src/old.ts'), remove: removing('src/old.ts', 2) }), twice('src/old.ts'));
});

test('the factory\'s own overreach lets its entry go, at every place, and an addition stands beside what stays; an entry with an expected file of either reader, another entry, the last one from before and one that is not there are refused', async () => {
  const wide = taskOf('scope: [src/a.ts, src/**, lib/**, src/**]');
  const files = creates('lib/new.ts');
  const own = scopeFindings(wide, files).filter((item) => item.problem.includes('src/**'));
  assert.deepEqual([own[0]!.kind, own[0]!.problem], ['overreach', 'scope: names src/**, and no change the goal needs falls under it.']);
  assert.equal(await saved(wide, { findings: own.slice(0, 1), files, remove: removing('src/**') }), withLine('scope: [src/a.ts, lib/**]', wide));
  // Removals come first: the addition does not count as covered by an entry that goes.
  const needs = about({ problem: 'src/deep/c.ts is missing.' });
  assert.equal(await saved(wide, { findings: [own[0]!, needs], files, remove: removing('src/**'), add: adding('src/deep/c.ts', 2) }), withLine('scope: [src/a.ts, lib/**, src/deep/c.ts]', wide));
  // An expected file falls under it by the glob or is the entry, whoever expects it.
  for (const given of [{ files: creates('src/new.ts') }, { files, codexFiles: creates('src/new.ts') }]) {
    assert.equal(await refused(wide, { findings: own.slice(0, 1), ...given, remove: removing('src/**') }), 'src/new.ts, which the check expects, falls under src/**.');
  }
  const exact = about({ kind: 'overreach', problem: 'src/old.ts is not needed.' });
  assert.equal(await refused(SCOPED, { findings: [exact], files: [{ path: 'src/old.ts', action: 'delete' }], remove: removing('src/old.ts') }), 'src/old.ts, which the check expects, falls under src/old.ts.');
  const star = taskOf('scope: [src/*, src/**, lib/**]');
  assert.equal(await refused(star, { findings: own.slice(0, 1), files, remove: removing('src/*') }), 'no overreach finding of the removal of src/* names that whole entry.');
  assert.equal(await refused(star, { findings: own.slice(0, 1), files, remove: removing('src') }), 'the entry of scope_remove 1 does not stand in scope:.');
  const one = taskOf('scope: [src/old.ts, src/old.ts]');
  for (const add of [undefined, adding('src/deep/c.ts')]) {
    assert.equal(await refused(one, { findings: [about({ kind: 'overreach', problem: 'src/old.ts is not needed, src/deep/c.ts is.' })], remove: removing('src/old.ts'), ...(add === undefined ? {} : { add }) }), 'no entry of scope: from before stays.');
  }
});

test('an addition that an entry or may_touch: covers is accepted and changes no byte, also for a sensitive path and with uneven spaces; a sensitive path that nothing covers is refused, by a built-in pattern and by one of the settings, whose empty list leaves the built-in ones', async () => {
  const misses = (path: string): CheckFinding[] => [about({ problem: `It misses ${path}.` })];
  const uneven = taskOf('scope: [ src/**,conf/**   package.json,  ]', 'may_touch: [.github/**]\n');
  for (const path of ['src/deep/c.ts', 'conf/app.yml', 'package.json', '.github/workflows/build.yml']) {
    assert.equal(await saved(uneven, { findings: misses(path), add: adding(path), sensitive: ['conf/**'] }), uneven, path);
  }
  // A change writes the whole line in one form, and only that line.
  assert.equal(await saved(uneven, { findings: misses('README.md'), add: adding('README.md') }), uneven.replace(/^scope: .*$/m, 'scope: [src/**, conf/**, package.json, README.md]'));
  const uncovered = (path: string): string => `${path} is a sensitive file that neither scope: nor may_touch: covers.`;
  for (const sensitive of [undefined, [], ['conf/**']]) {
    const given = (path: string): Given => ({ findings: misses(path), add: adding(path), ...(sensitive === undefined ? {} : { sensitive }) });
    assert.equal(await refused(SCOPED, given('package.json')), uncovered('package.json'));
    assert.equal(await refused(SCOPED, given('.github/workflows/build.yml')), uncovered('.github/workflows/build.yml'));
    if (sensitive?.length === 1) {
      assert.equal(await refused(SCOPED, given('conf/app.yml')), uncovered('conf/app.yml'));
    } else {
      assert.equal(await saved(SCOPED, given('conf/app.yml')), withLine('scope: [src/a.ts, src/old.ts, conf/app.yml]'));
    }
  }
  // What covered it goes in the same answer.
  const covering = taskOf('scope: [src/a.ts, conf/**]');
  assert.equal(await refused(covering, { findings: [about({ kind: 'overreach', problem: 'conf/** is too wide, conf/app.yml is enough.' })], remove: removing('conf/**'), add: adding('conf/app.yml'), sensitive: ['conf/**'] }), uncovered('conf/app.yml'));
});

test('all other lines of the front matter keep their bytes, with LF and with CRLF, the Jira estimate too, and an edit of the body goes with the change', async () => {
  const front = ['---', 'ticket: R-1', 'title: "Revise: me"   # kept', 'base: main', 'scope: [src/a.ts, src/old.ts]', '# Jira estimate R-1: 3', 'points: 3', 'may_touch:', '  - package.json', '---', '', '# R-1', '', 'scope: [src/a.ts, src/old.ts]', 'Change it.', ''];
  for (const eol of ['\n', '\r\n']) {
    const task = front.join(eol);
    const next = task.replace('scope: [src/a.ts, src/old.ts]', 'scope: [src/a.ts, README.md]').replace('Change it.', 'Change README.md.');
    assert.equal(await saved(task, {
      findings: [about({ problem: 'README.md is missing.' }), about({ kind: 'overreach', problem: 'src/old.ts is not needed.' })],
      add: adding('README.md'), remove: removing('src/old.ts', 2), edits: [{ findings: [1], old: 'Change it.', new: 'Change README.md.' }],
    }), next);
  }
});

test('the order of the answer is the order of the new entries; the last word of the planner and of another lets an addition save, and an unknown one refuses it', async () => {
  const given: Given = { findings: [about({ problem: 'README.md and lib/src/b.ts are missing.' })], add: [...adding('README.md')!, ...adding('lib/src/b.ts')!] };
  for (const word of ['planner', 'other'] as const) {
    assert.equal(await saved(SCOPED, { ...given, word }), withLine('scope: [src/a.ts, src/old.ts, README.md, lib/src/b.ts]'));
  }
  assert.equal(await refused(SCOPED, { ...given, word: 'unknown' }), 'scope: cannot change, because no planner is known to have written this Task.');
});

const offers = (prompt: string): boolean => prompt.includes('\n- scope_add adds the exact path of one file');
const FORM = 'the scope: line is not one list with entries on one line, scope: [a, b], without quotation marks and #';

test('every other form of the line, and an unknown author: the prompt offers no operation, says why and which line a waiting finding names, an answer with an operation is refused, and one that waits with the line or with null is accepted', async () => {
  const cases: Array<[scope: string, line: string | null, why: string, word?: LastWord]> = [
    ['scope:\n  - src/a.ts\n  - src/old.ts', 'scope:', FORM],
    ['scope: src/a.ts, src/old.ts', 'scope: src/a.ts, src/old.ts', FORM],
    ['scope: ["src/a.ts", src/old.ts]', 'scope: ["src/a.ts", src/old.ts]', FORM],
    ['scope: [\'src/a.ts\']', 'scope: [\'src/a.ts\']', FORM],
    ['scope: [src/a.ts, src/old.ts] # two', 'scope: [src/a.ts, src/old.ts] # two', FORM],
    ['scope: [src/a.ts]\nscope: [src/old.ts]', 'scope: [src/old.ts]', FORM],
    ['scope: []', 'scope: []', FORM],
    ['size: small', null, 'the Task has no scope: line'],
    ['scope: [src/a.ts, src/old.ts]', 'scope: [src/a.ts, src/old.ts]', 'no planner is known to have written this Task', 'unknown'],
  ];
  for (const [scope, line, why, word = 'planner'] of cases) {
    const task = taskOf(scope);
    const base = { findings: [about({ kind: 'overreach', problem: 'README.md is missing, src/old.ts is not needed.' })], files: creates('README.md'), word };
    for (const operation of [{ add: adding('README.md') }, { remove: removing('src/old.ts') }]) {
      assert.equal(await refused(task, { ...base, ...operation }), `scope: cannot change, because ${why}.`, scope);
    }
    for (const at of new Set([line, null])) {
      const { outcome, prompt } = await revise(task, { ...base, answers: [{ result: 'waits', line: at }] });
      assert.deepEqual(outcome, { ok: true, task, answers: [{ finding: 1, result: 'waits', reason: 'Done.', line: at }], tokens: TOKENS }, scope);
      assert.equal(offers(prompt), false, scope);
      assert.ok(prompt.includes(`\n- scope_add and scope_remove both stay empty, because ${why}. A finding about scope: gets waits.\n`), prompt);
      assert.ok(prompt.includes('\n- The front matter (the leading block between the --- lines) may not change.\n'));
      assert.deepEqual([prompt.includes('For a finding about scope: that waits it is the scope: line.'), prompt.includes('The Task has no scope: line, so for a finding about scope: that waits it is null.')], [line !== null, line === null], scope);
    }
  }
});

test('where the operations are allowed the prompt states them, the expected files of both readers and all sensitive patterns, asks for the scope: line of a finding that waits and for waits where a sensitive file is missing', async () => {
  const given: Given = { findings: [about({ problem: 'package.json is missing.' })], files: creates('src/b.ts', 'src/a.ts'), codexFiles: [...creates('src/b.ts'), { path: 'src/gone.ts', action: 'delete' }], sensitive: ['conf/**'], answers: [{ result: 'waits', line: 'scope: [src/a.ts, src/old.ts]' }] };
  const { outcome, prompt } = await revise(SCOPED, given);
  assert.equal(outcome.ok, true);
  assert.ok(offers(prompt));
  const line = (start: string): string => prompt.split('\n').find((text) => text.startsWith(start)) ?? assert.fail(start);
  assert.match(line('- The files that the check expects.'), /can be added where a finding names it.*no entry that one of them falls under can be removed: `src\/b\.ts` \(create\), `src\/a\.ts` \(create\), `src\/gone\.ts` \(delete\)\.$/);
  const sensitive = line('- A sensitive file');
  assert.match(sensitive, /a finding that misses one gets waits/);
  for (const pattern of [...SENSITIVE_PATHS, 'conf/**']) {
    assert.ok(sensitive.includes(`\`${pattern}\``), pattern);
  }
  assert.match(line('- The front matter'), /may not change, except for its scope: line through scope_add and scope_remove\.$/);
  assert.match(line('- line is null'), /For a finding about scope: that waits it is the scope: line\./);
  assert.match((await revise(SCOPED, { ...given, files: [], codexFiles: [] })).prompt, /falls under can be removed: \(none\)\.\n/);
});

test('a waiting finding that quotes the scope: line keeps the line as it is saved, and one that quotes another line keeps that', async () => {
  const quoted = 'scope: [src/a.ts, src/old.ts]';
  const given: Given = {
    findings: [about({ problem: 'README.md is missing.' }), about({ problem: 'package.json is missing.' }), about({ problem: 'The base is another one.' })],
    add: adding('README.md'), answers: [{}, { result: 'waits', line: ` ${quoted} ` }, { result: 'waits', line: 'base: main' }],
  };
  const linesOf = async (more: Given): Promise<Array<string | null>> => {
    const { outcome } = await revise(SCOPED, more);
    assert.ok(outcome.ok, JSON.stringify(outcome));
    return outcome.answers!.map((answer) => answer.line);
  };
  assert.deepEqual(await linesOf(given), [null, 'scope: [src/a.ts, src/old.ts, README.md]', 'base: main']);
  assert.deepEqual(await linesOf({ ...given, findings: [about({ problem: 'src/a.ts is missing.' }), ...given.findings.slice(1)], add: adding('src/a.ts') }), [null, quoted, 'base: main']);
  // The line of the answer is still one of the checked text.
  assert.equal(await refused(SCOPED, { ...given, answers: [{}, { result: 'waits', line: 'scope: [src/a.ts, src/old.ts, README.md]' }, { result: 'dropped' }] }), 'the line of finding 2 is neither a protected line nor one of the front matter.');
});
