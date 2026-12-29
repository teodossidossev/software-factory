// End-to-end execution tests: the real `sf serve` and `sf` CLI with private config and state
// directories, throwaway Git repositories and the fake Claude Code (test/support/fake-claude.ts)
// as the Implementer executable. Tools are driven through the official MCP client. Since SF-019
// every job works in a worktree of the checkout, Clean prepares the branch, and several jobs of a
// workspace run at once. The Implementer's session is test/execution-sessions.test.ts's; the sandbox
// placeholders, the Task's scope, sensitive paths, images, the Fix round limit and the cloud
// credentials are test/execution-guards.test.ts's (split so that no file runs near run-tests'
// per-file limit).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs, { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { Execution } from '../src/execution.js';
import { iterationLimitMessage } from '../src/execution/turns.js';
import { type Job, type JobState, JobStore, runningJobs } from '../src/jobs.js';
import { runnerLauncher } from '../src/runner.js';
import { QueueStore } from '../src/queue.js';
import { resolveWorkspace, saveRegistry } from '../src/registry.js';
import { FACTORY_PROMPT_RULES, factoryPrompt } from '../src/prompts.js';
import { taskSha256 } from '../src/task-file.js';
import {
  assertRules, bwrapLog, call, type Env, FAKE, fakeLog, git, implementerRun, type LoggedRun, newEnv, newRepo, processEnv, putRules, putTask, readyCheck, refused, runCli, script, serve, stop, task, temp, turnsStarted,
  jobPrompt, waitFor, wholeFlow,
} from './support/harness.js';
import { APP, eventually, TICKET, TIMEOUT, world, type World } from './support/own-workflow.js';
import { LONG } from './support/pause.js';

wholeFlow();

function mrText(header: string): string {
  return [
    header, '',
    '## What', 'Changes the README.', '## Why', 'The ticket asks for it.', '## How', 'One line.', '## Why the change', 'Readers need it.',
    '## Special things to note', '- None.', '## Change outline', '- README.md', '## Testing', 'npm test: passed', '## Screenshots', 'N/A',
    '## Checklist', '- [x] Branch name', '- [x] Target branch', '',
  ].join('\n');
}

// The Implementer's runs, and the user's messages told inside one, each with its run's session.
async function toldLog(env: Env): Promise<{ runs: LoggedRun[]; told: Array<{ told: string; sessionId: string }> }> {
  const log = (await fakeLog(env)) as Array<LoggedRun | { told: string; sessionId: string }>;
  return { runs: log.filter((entry) => !('told' in entry)) as LoggedRun[], told: log.filter((entry) => 'told' in entry) };
}

// The checkout's working tree and index as one string, to compare before and after a job.
function treeState(repo: string): string {
  return [git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), git(repo, 'rev-parse', 'HEAD'), git(repo, 'status', '--porcelain', '--untracked-files=all').replace(/^\?\? \.software-factory\/.*\n/gm, '')].join('|');
}

test('full cycle in a worktree: start, awaiting_review with Report, Patch and files, request_fix, Clean prepares the branch, approve pushes; the checkout is untouched', async () => {
  // SF_SMOKE_PROBE_ALLOW (SF-104) set by the user: a real install's state directory ignores it.
  const env = await newEnv('cycle', { CLAUDE_CODE_SESSION_ID: 'outer', CLAUDE_CODE_CHILD_SESSION: '1', ANTHROPIC_API_KEY: 'test-key', SF_SMOKE_PROBE_ALLOW: 'node probe.mjs > probe.json' });
  const repo = await newRepo(env, 'cycle-repo', true);
  await putTask(env, repo, 'DEMO-1', 'Export as CSV!');
  await script(env, [
    {
      tool: true,
      denials: ['Bash'],
      text: '# Report: DEMO-1, iteration 1\n\n## Done\nChanged the README.',
      write: { 'README.md': 'hello world\n', 'src/new.ts': 'export {};\n', 'debug.log': 'ignored\n' },
    },
    // This turn and the next wait until the test has seen the job's state at their start.
    { waitFile: 'fix-seen', costTotal: 0.05, text: '# Report: DEMO-1, iteration 2\n\n## Fix 1 items\n| 1 | x | fixed | |', write: { 'src/new.ts': 'export const x = 1;\n' } },
    // The MR text turn at Clean: the factory commits and rebases.
    { waitFile: 'clean-seen', write: { '.software-factory/DEMO-1.mr.md': mrText('feat(DEMO-1): Export as CSV') }, text: '# Report: DEMO-1, MR preparation 1\n\n## Done\nWrote the MR text.' },
  ]);
  const before = treeState(repo);
  const served = await serve(env);

  const started = await call(served, 'start', { workspace: 'app', ticket: 'DEMO-1' });
  const worktree = join(env.state, 'worktrees', 'app', 'DEMO-1');
  assert.deepEqual(started, { branch: 'DEMO-1-export-as-csv', state: 'working', check_after_minutes: 15, worktree });
  assert.equal((await refused(served, 'write_task', { workspace: 'app', ticket: 'DEMO-1', content: task('DEMO-1', 'Other') })).code, 'job_active');
  // The worktree is on the branch at origin/main, with the Task file copied in; the checkout stays on main.
  assert.equal(git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'DEMO-1-export-as-csv');
  assert.equal(git(worktree, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'origin/main'));
  assert.equal(await readFile(join(worktree, '.software-factory', 'DEMO-1.md'), 'utf8'), task('DEMO-1', 'Export as CSV!'));
  assert.equal(treeState(repo), before);
  assert.ok(git(repo, 'worktree', 'list').includes(worktree));

  const first = await waitFor(served, 'DEMO-1', 'awaiting_review', 1);
  assert.equal(first.branch, 'DEMO-1-export-as-csv');
  assert.equal(first.check_after_minutes, null);
  assert.match(first.report, /^# Report: DEMO-1, iteration 1\n/);
  assert.match(first.report, /\n## Changed files\n\n\| Path \| Added \| Removed \|\n\|---\|---\|---\|\n\| README\.md \| 1 \| 1 \|\n\| src\/new\.ts \| 1 \| 0 \|\n/);
  assert.match(first.report, /\n## Denied actions\n\n- Bash\n$/);
  assert.doesNotMatch(first.report, /secret-input|### Sensitive|### Deleted/);
  assert.deepEqual(first.files, { sensitive: [], deleted: [] });
  const patch = first.patch;
  assert.equal(patch.offset, 0);
  assert.equal(patch.next_offset, null);
  assert.match(patch.text, /^diff --git a\/README\.md b\/README\.md\n/);
  assert.match(patch.text, /\+\+\+ b\/src\/new\.ts/);
  assert.doesNotMatch(patch.text, /debug\.log|\.software-factory/);
  const page = await call(served, 'check', { workspace: 'app', ticket: 'DEMO-1', max_bytes: 64 });
  assert.deepEqual([page.patch.offset, page.patch.next_offset, page.patch.sha256], [0, 64, patch.sha256]);
  const next = await call(served, 'check', { workspace: 'app', ticket: 'DEMO-1', offset: 64, max_bytes: 64 });
  assert.equal(next.patch.text, patch.text.slice(64, 128));

  // The files were written in the worktree, never in the checkout.
  assert.equal(await readFile(join(worktree, 'README.md'), 'utf8'), 'hello world\n');
  assert.equal(await readFile(join(repo, 'README.md'), 'utf8'), 'hello\n');
  assert.equal(treeState(repo), before);
  const jobDir = join(env.state, 'jobs', 'app', 'DEMO-1');
  const meta = JSON.parse(await readFile(join(jobDir, 'iterations', '001', 'meta.json'), 'utf8'));
  // SF-059: a repository without rule files gives no block (the prompts below are today's) and an empty list.
  assert.equal(await readFile(join(jobDir, 'rules.md'), 'utf8'), '');
  assert.deepEqual(JSON.parse(await readFile(join(jobDir, 'iterations', '001', 'rules.json'), 'utf8')).files, []);
  assert.deepEqual([meta.iteration, meta.denials, meta.patch_truncated, meta.submodule_changed, meta.cost_usd, meta.cost_usd_total], [1, ['Bash'], false, [], 0.0123, 0.0123]);
  // The branch tracks nothing, so a later push cannot go to origin/main by accident.
  assert.throws(() => git(repo, 'config', '--get', 'branch.DEMO-1-export-as-csv.remote'));
  assert.deepEqual(meta.changed_files, [{ path: 'README.md', added: 1, removed: 1 }, { path: 'src/new.ts', added: 1, removed: 0 }]);
  // The structured file list (SF-024): status, sensitivity and counts.
  assert.deepEqual(meta.files, [
    { path: 'README.md', status: 'modified', sensitive: 'no', scope: 'none', additions: 1, deletions: 1 },
    { path: 'src/new.ts', status: 'added', sensitive: 'no', scope: 'none', additions: 1, deletions: 0 },
  ]);

  const fix = await call(served, 'request_fix', { workspace: 'app', ticket: 'DEMO-1', content: '1. src/new.ts: export a value.' });
  assert.deepEqual([fix.state, fix.iteration, fix.check_after_minutes], ['working', 1, 5]);
  await writeFile(join(env.home, 'fix-seen'), '');
  const taskText = await readFile(join(repo, '.software-factory', 'DEMO-1.md'), 'utf8');
  assert.equal(taskText, `${task('DEMO-1', 'Export as CSV!')}\n\n## Fix 1\n\nReview by Claude: ${fix.review.summary}\n\n1. [R1, major] \`README.md\`: 1. src/new.ts: export a value. Expected: As asked.\n`);
  // SF-081: the Fix section is recorded in the ticket's history, by the factory, with its number and
  // the sha256 of the text it left.
  const fixRecord = JSON.parse((await readFile(join(env.state, 'tickets', 'app', 'DEMO-1', 'history.jsonl'), 'utf8')).trimEnd().split('\n').at(-1)!);
  assert.deepEqual([fixRecord.kind, fixRecord.by, fixRecord.fix, fixRecord.sha256], ['fix_added', 'factory', 1, taskSha256(taskText)]);
  const second = await waitFor(served, 'DEMO-1', 'awaiting_review', 2);
  assert.match(second.report, /^# Report: DEMO-1, iteration 2\n/);
  assert.doesNotMatch(second.report, /Denied actions/);
  assert.match(second.patch.text, /\+export const x = 1;/);
  // The Fix section reached the worktree's copy before the turn.
  assert.equal(await readFile(join(worktree, '.software-factory', 'DEMO-1.md'), 'utf8'), taskText);

  let log = await fakeLog(env);
  assert.deepEqual(log.map((entry) => entry.prompt), [
    factoryPrompt('/implement .software-factory/DEMO-1.md', 'DEMO-1', 1, undefined, git(repo, 'rev-parse', 'origin/main').trim(), true),
    factoryPrompt('/implement .software-factory/DEMO-1.md Fix 1', 'DEMO-1', 2, undefined, git(repo, 'rev-parse', 'origin/main').trim(), true),
  ]);
  assert.deepEqual(log.map((entry) => entry.cwd), [worktree, worktree]);
  assert.match(log[0]!.prompt, /^\/implement \.software-factory\/DEMO-1\.md\n\nRules from the Software Factory:\n/);
  assert.match(log[1]!.prompt, /  # Report: DEMO-1, iteration 2\n/);
  const meta2 = JSON.parse(await readFile(join(jobDir, 'iterations', '002', 'meta.json'), 'utf8'));
  assert.deepEqual([meta2.cost_usd, meta2.cost_usd_total], [0.0377, 0.05]);
  assert.equal(log[1]!.sessionId, log[0]!.sessionId);
  assert.ok(log[1]!.argv.includes(`--resume=${log[0]!.sessionId}`));
  for (const flag of ['--permission-mode=auto', '--setting-sources=user,project', '--max-turns=150']) {
    assert.ok(log[1]!.argv.includes(flag), flag);
  }
  // A real job's query() options carry no allowedTools (SF-104), and its mode is auto.
  for (const entry of log) {
    assert.ok(entry.argv.includes('--permission-mode=auto'));
    assert.deepEqual(entry.argv.filter((arg) => arg.startsWith('--allowedTools')), []);
  }
  assert.ok(log[0]!.argv.some((arg) => arg.startsWith('--disallowedTools=') && arg.includes('Bash(git commit:*)') && arg.includes('Read(**/.env)')));
  assert.ok(log[0]!.env.includes('ANTHROPIC_API_KEY'));
  for (const name of ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'SF_STATE_DIR', 'SF_CLAUDE']) {
    assert.ok(!log[0]!.env.includes(name), name);
  }
  let job = JSON.parse(await readFile(join(jobDir, 'job.json'), 'utf8'));
  // SF-065: a Task file without an image reference gives no image block, no attachments record and
  // no attachments event.
  assert.ok(log.every((entry) => entry.blocks === undefined));
  assert.equal(job.attachments, undefined);
  assert.doesNotMatch(await readFile(join(jobDir, 'events.jsonl'), 'utf8'), /"attachments"|"images"/);
  assert.equal(job.session_id, log[0]!.sessionId);
  assert.equal(job.worktree, worktree);

  // approve is not available before Clean: the branch is prepared at Clean.
  assert.equal((await runCli(env, ['approve', 'app', 'DEMO-1'])).code, 1);
  // Clean: the MR preparation turn runs in the worktree, then the branch holds one commit on top
  // of origin/main; the worktree stays until the push (SF-073), with the branch checked out.
  const preparing = await call(served, 'mark_clean', { workspace: 'app', ticket: 'DEMO-1' });
  assert.deepEqual([preparing.state, preparing.iteration, preparing.branch], ['preparing_mr', 2, 'DEMO-1-export-as-csv']);
  await writeFile(join(env.home, 'clean-seen'), '');
  const clean = await waitFor(served, 'DEMO-1', 'ready_for_human_review', 2);
  // The factory adds its own test run to the MR text.
  const checked = mrText('feat(DEMO-1): Export as CSV').replace('npm test: passed\n', 'npm test: passed\n\n### Checks\n- Tests: passed in <n> s.\n\n');
  assert.deepEqual([clean.report, clean.patch.sha256, clean.mr.replace(/passed in \d+ s\./, 'passed in <n> s.')], [second.report, second.patch.sha256, checked]);
  assert.ok((await stat(worktree)).isDirectory());
  assert.ok(git(repo, 'worktree', 'list').includes(worktree));
  assert.equal(git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'DEMO-1-export-as-csv');
  assert.equal(git(repo, 'rev-list', '--count', 'origin/main..DEMO-1-export-as-csv').trim(), '1');
  assert.equal(git(repo, 'log', '-1', '--format=%s', 'DEMO-1-export-as-csv').trim(), 'feat(DEMO-1): Export as CSV');
  assert.equal(git(repo, 'show', 'DEMO-1-export-as-csv:src/new.ts'), 'export const x = 1;\n');
  assert.equal(treeState(repo), before);
  job = JSON.parse(await readFile(join(jobDir, 'job.json'), 'utf8'));
  assert.deepEqual([job.worktree, job.prepared_commit, job.base_commit, job.target_commit], [worktree, git(repo, 'rev-parse', 'DEMO-1-export-as-csv').trim(), git(repo, 'rev-parse', 'origin/main').trim(), git(repo, 'rev-parse', 'origin/main').trim()]);
  log = await fakeLog(env);
  assert.equal(log.length, 3);
  assert.match(log[2]!.prompt, /^MR preparation for DEMO-1 on branch DEMO-1-export-as-csv\./);
  assert.equal(log[2]!.cwd, worktree);
  // The branch is in the checkout's repository (the kept worktree holds it); the checkout itself
  // is still on main.
  assert.equal(git(repo, 'show', 'DEMO-1-export-as-csv:src/new.ts'), 'export const x = 1;\n');
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main');

  const watched = await runCli(env, ['watch', 'app', 'DEMO-1', '--once']);
  assert.equal(watched.code, 0, watched.stderr);
  const lines = watched.stdout;
  assert.match(lines, /^\d\d:\d\d:\d\d \[0\] state - -> starting$/m);
  assert.match(lines, /\[1\] > \/implement \.software-factory\/DEMO-1\.md$/m);
  assert.match(lines, /\[1\] tool_use Bash \{"command":"npm test","description":"Run the tests"\}$/m);
  assert.match(lines, /\[1\] state working -> awaiting_review$/m);
  assert.match(lines, /\[2\] state awaiting_review -> preparing_mr$/m);
  assert.match(lines, /\[2\] state preparing_mr -> ready_for_human_review$/m);

  // The Implementer's 0.05 and the two reviews' 0.0456 each. The cost of the MR text's turn is not known: the
  // fake's total is below the one before it.
  const status = await runCli(env, ['status']);
  assert.match(status.stdout, /^WORKSPACE\s+TICKET\s+STATE\s+ITER\s+BRANCH\s+SINCE\s+EST_USD\s+ELAPSED\s+ERROR\napp\s+DEMO-1\s+ready_for_human_review\s+2\s+DEMO-1-export-as-csv\s+\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\s+>=0\.1412\s+\d{2,}:\d\d:\d\d\s*$/m);
  const one = await runCli(env, ['status', 'app', 'DEMO-1']);
  assert.match(one.stdout, /\nsensitive: none\ndeleted: none\n$/);
  assert.equal((await refused(served, 'write_task', { workspace: 'app', ticket: 'DEMO-1', content: task('DEMO-1', 'Other') })).code, 'job_active');

  // approve of the prepared commit, which it has to name: the push, nothing else; the branch lands in origin as prepared.
  const unnamed = await runCli(env, ['approve', 'app', 'DEMO-1']);
  assert.equal(unnamed.code, 1);
  assert.match(unnamed.stderr, new RegExp(`^sf: The push of app/DEMO-1 needs your approval of this run and of the commit it sends \\(${job.prepared_commit}\\)`));
  assert.equal(git(join(temp, 'cycle-repo-origin.git'), 'branch', '--list', 'DEMO-1-export-as-csv'), '');
  const approved = await runCli(env, ['approve', 'app', 'DEMO-1', '--commit', job.prepared_commit]);
  assert.equal(approved.code, 0, approved.stdout + approved.stderr);
  assert.match(approved.stdout, /^state: pushed\nbranch: DEMO-1-export-as-csv\ntitle: feat\(DEMO-1\): Export as CSV$/m);
  assert.equal(git(join(temp, 'cycle-repo-origin.git'), 'rev-parse', 'DEMO-1-export-as-csv').trim(), job.prepared_commit);
  assert.equal((await fakeLog(env)).length, 3);
  assert.equal((await call(served, 'check', { workspace: 'app', ticket: 'DEMO-1' })).state, 'pushed');
  // The push removed the worktree.
  await assert.rejects(stat(worktree), { code: 'ENOENT' });
  assert.ok(!git(repo, 'worktree', 'list').includes(worktree));
  assert.equal((await new JobStore(env.state).read('app', 'DEMO-1'))!.worktree, null);
  assert.equal(treeState(repo), before);
  await stop(served);
  await assert.rejects(stat(join(env.state, 'sf.sock')), { code: 'ENOENT' });
  assert.match((await runCli(env, ['status', 'app', 'DEMO-1'])).stdout, /pushed/);
});

test('coding rules (SF-059): every turn gets the stored <rules> block as its recorded system prompt and no message holds it; rules.md and rules.json once at Start, at the base commit, copied into each iteration; none for a job without rules.md', async () => {
  const env = await newEnv('exec-rules');
  const repo = await newRepo(env, 'exec-rules-repo', true, null);
  const block = await putRules(env, repo);
  const base = git(repo, 'rev-parse', 'origin/main').trim();
  await putTask(env, repo, 'K-1', 'Follow the rules');
  const jobDir = join(env.state, 'jobs', 'app', 'K-1');
  await script(env, [
    // The job edits a rule in its worktree: the rules it was given stay as at the base commit.
    { write: { 'README.md': 'hello rules\n', 'docs/style.md': '# Style\n\nAnything goes.\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello again\n' }, text: 'Report of iteration 2' },
    { write: { 'README.md': 'hello three\n' }, text: 'Report of iteration 3' },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'K-1' });
    await waitFor(served, 'K-1', 'awaiting_review', 1);
    assert.equal(await readFile(join(jobDir, 'rules.md'), 'utf8'), block);
    const list = JSON.parse(await readFile(join(jobDir, 'rules.json'), 'utf8'));
    assert.deepEqual([list.commit, list.max_bytes, list.left_out, list.skipped], [base, 48 * 1024, [], []]);
    assert.deepEqual(list.files.map((file: { source: string; path: string }) => `${file.source}: ${file.path}`), ['repository: AGENTS.md', 'repository: docs/style.md', 'workspace: rules/app.md']);
    assert.deepEqual(JSON.parse(await readFile(join(jobDir, 'iterations', '001', 'rules.json'), 'utf8')), list);
    await call(served, 'request_fix', { workspace: 'app', ticket: 'K-1', content: '1. README.md: again.' });
    await waitFor(served, 'K-1', 'awaiting_review', 2);
    assert.deepEqual(JSON.parse(await readFile(join(jobDir, 'iterations', '002', 'rules.json'), 'utf8')), list);
    // A job without rules.md: no iterations/NNN/rules.json.
    await rm(join(jobDir, 'rules.md'));
    await call(served, 'request_fix', { workspace: 'app', ticket: 'K-1', content: '1. README.md: once more.' });
    await waitFor(served, 'K-1', 'awaiting_review', 3);
    await assert.rejects(stat(join(jobDir, 'iterations', '003', 'rules.json')), { code: 'ENOENT' });
    const log = await fakeLog(env);
    assert.deepEqual(log.map((entry) => entry.prompt), [
      await jobPrompt(env, '/implement .software-factory/K-1.md', 'K-1', 1),
      await jobPrompt(env, '/implement .software-factory/K-1.md Fix 1', 'K-1', 2),
      await jobPrompt(env, '/implement .software-factory/K-1.md Fix 2', 'K-1', 3),
    ]);
    assert.ok(block.includes('\n\n### repository: docs/style.md\n\n# Style\n\nName things plainly.\n'));
    log.slice(0, 2).forEach((run) => assertRules(run, block));
  } finally {
    await stop(served);
  }
});

test('coding rules: a job without rules, its rules.md empty or missing, gets the SDK\'s default system prompt; Restart collects the rules again and gives the new block', async () => {
  const env = await newEnv('exec-rules-none');
  const repo = await newRepo(env, 'exec-rules-none-repo', false, null);
  await putTask(env, repo, 'K-8', 'No rules yet');
  await putTask(env, repo, 'K-10', 'No rules at all');
  const turn = (text: string): Record<string, unknown> => ({ write: { 'README.md': `${text}\n` }, text: 'Report' });
  await script(env, [turn('hello empty'), { delayMs: LONG }, turn('hello none'), turn('hello rules')]);
  const served = await serve(env);
  const stored = join(env.state, 'jobs', 'app', 'K-8', 'rules.md');
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'K-10' });
    await waitFor(served, 'K-10', 'awaiting_review', 1);
    assert.equal(await readFile(join(env.state, 'jobs', 'app', 'K-10', 'rules.md'), 'utf8'), '');
    await call(served, 'start', { workspace: 'app', ticket: 'K-8' });
    await turnsStarted(env, 2);
    assert.equal((await runCli(env, ['pause', 'app', 'K-8'])).code, 0);
    await rm(stored);
    assert.equal((await runCli(env, ['resume', 'app', 'K-8'])).code, 0);
    await waitFor(served, 'K-8', 'awaiting_review', 1);
    const block = await putRules(env, repo);
    assert.equal((await runCli(env, ['abort', 'app', 'K-8'])).code, 0);
    assert.equal((await runCli(env, ['restart', 'app', 'K-8'])).code, 0);
    await waitFor(served, 'K-8', 'awaiting_review', 1);
    const log = await fakeLog(env);
    assert.equal(log.length, 3);
    ['', '', block].forEach((given, index) => assertRules(log[index]!, given));
    assert.equal(log[2]!.prompt, await jobPrompt(env, '/implement .software-factory/K-8.md', 'K-8', 1));
  } finally {
    await stop(served);
  }
});

test('coding rules: two jobs with the same 400 KiB of rules get the same system prompt byte for byte through the wrapper; a rules.md that is there and cannot be read fails the turn before any session, and the next turn asks for it again', async (t) => {
  const env = await newEnv('exec-rules-large', { SF_RULES_MAX_BYTES: String(1024 * 1024) });
  const repo = await newRepo(env, 'exec-rules-large-repo', false, null);
  // Two-byte characters and quotes across the pipe's chunks: the block must come out as the bytes stored.
  const line = 'Überall "gleich": \\n is no newline, ünd … sö on.\n';
  await mkdir(join(env.config, 'rules'), { recursive: true });
  await writeFile(join(env.config, 'rules', 'app.md'), line.repeat(Math.ceil((400 * 1024) / Buffer.byteLength(line))));
  const tickets = ['K-6', 'K-7'];
  await Promise.all(tickets.map((ticket) => putTask(env, repo, ticket, `Large rules ${ticket}`)));
  await script(env, tickets.map((ticket) => ({ write: { 'README.md': `hello ${ticket}\n` }, text: 'Report of iteration 1' })));
  const served = await serve(env);
  const stored = (ticket: string): string => join(env.state, 'jobs', 'app', ticket, 'rules.md');
  try {
    for (const ticket of tickets) {
      await call(served, 'start', { workspace: 'app', ticket });
      await waitFor(served, ticket, 'awaiting_review', 1);
    }
    const log = await fakeLog(env);
    assert.equal(log.length, 2);
    for (const [index, ticket] of tickets.entries()) {
      const block = await readFile(stored(ticket));
      assert.ok(block.length > 400 * 1024, String(block.length));
      assertRules(log[index]!, block.toString('utf8'));
      assert.deepEqual(Buffer.from(log[index]!.systemPrompt![0]!, 'utf8'), block);
      assert.equal(log[index]!.prompt, await jobPrompt(env, `/implement .software-factory/${ticket}.md`, ticket, 1));
      assert.ok(!log[index]!.argv.some((arg) => arg.includes('Überall')), 'never on the command line');
    }
    assert.deepEqual(log[0]!.systemPrompt, log[1]!.systemPrompt);
    // The Implementer's two turns, beside the reviews (Claude Code with a JSON Schema).
    assert.equal((await bwrapLog(env, { implementer: true })).filter((run) => implementerRun(run) && !run.argv.some((arg) => arg.startsWith('--json-schema'))).length, 2);

    if (process.getuid?.() === 0) {
      t.diagnostic('root reads any file: the unreadable rules.md is not tested');
      return;
    }
    // K-9, paused in its first turn: the Resume's new session finds rules.md unreadable.
    await putTask(env, repo, 'K-9', 'Unreadable rules');
    await script(env, [{ delayMs: LONG }, { write: { 'README.md': 'hello K-9\n' }, text: 'Report of iteration 1' }]);
    await call(served, 'start', { workspace: 'app', ticket: 'K-9' });
    await turnsStarted(env, 1);
    assert.equal((await runCli(env, ['pause', 'app', 'K-9'])).code, 0);
    await chmod(stored('K-9'), 0o000);
    await runCli(env, ['resume', 'app', 'K-9']);
    await waitFor(served, 'K-9', 'needs_human', 0);
    const job = (await new JobStore(env.state).read('app', 'K-9'))!;
    assert.deepEqual([job.error?.code, job.error?.message], ['session_failed', "The job's stored coding rules (rules.md) could not be read (EACCES)."]);
    assert.equal((await fakeLog(env)).length, 2, 'no session started without the rules');
    await chmod(stored('K-9'), 0o600);
    assert.equal((await runCli(env, ['say', 'app', 'K-9', 'Go', 'on.'])).code, 0);
    await waitFor(served, 'K-9', 'awaiting_review', 1);
    assertRules((await fakeLog(env)).at(-1)!, await readFile(stored('K-9'), 'utf8'));
  } finally {
    await stop(served);
  }
});

test('coding rules (SF-059): a Start whose rules cannot be collected fails without an Implementer session; once fixed, sf restart starts it with them', async (t) => {
  if (process.getuid?.() === 0) {
    t.skip('root reads any file');
    return;
  }
  const env = await newEnv('exec-rules-failed');
  const repo = await newRepo(env, 'exec-rules-failed-repo', false, null);
  const block = await putRules(env, repo);
  await putTask(env, repo, 'K-2', 'Rules or nothing');
  await script(env, [{ write: { 'README.md': 'hello rules\n' }, text: 'Report of iteration 1' }]);
  const ownRules = join(env.config, 'rules', 'app.md');
  await chmod(ownRules, 0o000);
  const served = await serve(env);
  try {
    const failure = await refused(served, 'start', { workspace: 'app', ticket: 'K-2' });
    assert.deepEqual(failure, { code: 'rules_failed', message: 'The rules file rules/app.md could not be read (EACCES). Fix it, then sf restart the ticket.' });
    const job = (await new JobStore(env.state).read('app', 'K-2'))!;
    assert.deepEqual([job.state, job.error?.code], ['failed', 'rules_failed']);
    await assert.rejects(stat(join(env.state, 'jobs', 'app', 'K-2', 'rules.md')), { code: 'ENOENT' });
    await assert.rejects(stat(join(env.home, 'fake-claude.log')), { code: 'ENOENT' });
    const listed = await runCli(env, ['rules', 'app', 'K-2']);
    assert.equal(listed.stdout, `The job of app/K-2 failed at Start: ${failure.message}\n`);

    await chmod(ownRules, 0o600);
    const restarted = await runCli(env, ['restart', 'app', 'K-2']);
    assert.equal(restarted.code, 0, restarted.stderr);
    await waitFor(served, 'K-2', 'awaiting_review', 1);
    const [run] = await fakeLog(env);
    assert.equal(run!.prompt, await jobPrompt(env, '/implement .software-factory/K-2.md', 'K-2', 1));
    assertRules(run!, block);
  } finally {
    await chmod(ownRules, 0o600);
    await stop(served);
  }
});

// A start that fails after its rules were stored

const FIX_AND_RESTART = 'Fix it, then sf restart the ticket.';
const NOT_PREPARED = 'The job could not be prepared';

// The served start of a ticket whose base comes from an origin. While Git fetches it, after the new claim,
// job.json is copied to claimed.json and the shell command runs, which gets the path of the Task file as $task.
async function duringFetch(name: string, ticket: string, shell: string): Promise<{ env: Env; repo: string; jobDir: string; worktree: string; branch: string; claimed(): Promise<Job> }> {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, true);
  await putTask(env, repo, ticket, 'Prepare it');
  const jobDir = join(env.state, 'jobs', 'app', ticket);
  const wrapper = join(env.home, 'upload-pack.sh');
  await writeFile(wrapper, `#!/bin/sh\nif [ -e '${jobDir}/job.json' ]; then cp '${jobDir}/job.json' '${env.home}/claimed.json'\ntask='${join(repo, '.software-factory', `${ticket}.md`)}'\n${shell}\nfi\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
  git(repo, 'config', 'remote.origin.uploadpack', wrapper);
  return {
    env, repo, jobDir, worktree: join(env.state, 'worktrees', 'app', ticket), branch: `${ticket}-prepare-it`,
    claimed: async () => JSON.parse(await readFile(join(env.home, 'claimed.json'), 'utf8')) as Job,
  };
}

test('preparation: a Task file removed while the base is fetched ends the start as failed, with the same words for the caller and the record, and frees its place; with the file back sf restart starts the job', async () => {
  const { env, repo, worktree, branch, claimed } = await duringFetch('prepare-advisory', 'K-20', 'rm -f "$task"');
  await script(env, [{ write: { 'README.md': 'hello again\n' }, text: 'Report of iteration 1' }]);
  const served = await serve(env);
  try {
    const failure = await refused(served, 'start', { workspace: 'app', ticket: 'K-20' });
    assert.deepEqual(failure, { code: 'start_failed', message: `The Task file of app/K-20 could not be read (ENOENT). ${FIX_AND_RESTART}` });
    const job = (await new JobStore(env.state).read('app', 'K-20'))!;
    assert.deepEqual([(await claimed()).state, (await claimed()).created_at], ['starting', job.created_at]);
    assert.deepEqual([job.state, job.error, job.worktree], ['failed', failure, worktree]);
    assert.match((await runCli(env, ['queue', 'list'])).stdout, /^running: 0$/m);
    assert.equal(git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), branch);
    await assert.rejects(stat(join(env.home, 'fake-claude.log')), { code: 'ENOENT' });

    git(repo, 'config', '--unset', 'remote.origin.uploadpack');
    await putTask(env, repo, 'K-20', 'Prepare it');
    const restarted = await runCli(env, ['restart', 'app', 'K-20']);
    assert.equal(restarted.code, 0, restarted.stderr);
    await waitFor(served, 'K-20', 'awaiting_review', 1);
  } finally {
    await stop(served);
  }
});

test('preparation: with a required approval the same removal leaves the start the approved text', async () => {
  const { env, repo, jobDir, worktree, claimed } = await duringFetch('prepare-required', 'K-21', 'rm -f "$task"');
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nplanning:\n  approval: {mode: required}\n');
  const file = join(repo, '.software-factory', 'K-21.md');
  const text = await readFile(file, 'utf8');
  await script(env, [{ delayMs: LONG }]);
  const served = await serve(env);
  try {
    const approved = await runCli(env, ['plan', 'approve', 'app', 'K-21']);
    assert.equal(approved.code, 0, approved.stderr);
    assert.equal((await call(served, 'start', { workspace: 'app', ticket: 'K-21' })).state, 'working');
    assert.equal((await claimed()).state, 'starting');
    await assert.rejects(stat(file), { code: 'ENOENT' });
    assert.equal(await readFile(join(worktree, '.software-factory', 'K-21.md'), 'utf8'), text);
    assert.equal(await readFile(join(jobDir, 'task.md'), 'utf8'), text);
    assert.equal((await new JobStore(env.state).read('app', 'K-21'))!.task_sha256, taskSha256(text));
    await turnsStarted(env, 1);
    assert.equal((await runCli(env, ['abort', 'app', 'K-21'])).code, 0);
  } finally {
    await stop(served);
  }
});

test('preparation: a job aborted while its base is fetched keeps its record, and the start says that it ended', async () => {
  const { env, jobDir } = await duringFetch('prepare-aborted', 'K-22', 'touch "$HOME/fetching"\nwhile [ ! -e "$HOME/go" ]; do sleep 0.05; done');
  const served = await serve(env);
  try {
    const starting = refused(served, 'start', { workspace: 'app', ticket: 'K-22' });
    await eventually(() => existsSync(join(env.home, 'fetching')), Boolean);
    const aborted = await runCli(env, ['abort', 'app', 'K-22']);
    assert.equal(aborted.code, 0, aborted.stderr);
    const record = await readFile(join(jobDir, 'job.json'), 'utf8');
    assert.equal((JSON.parse(record) as Job).state, 'aborted');
    await writeFile(join(env.home, 'go'), '');
    assert.deepEqual(await starting, { code: 'job_ended', message: 'The job for app/K-22 ended while it was starting.' });
    assert.equal(await readFile(join(jobDir, 'job.json'), 'utf8'), record);
  } finally {
    await writeFile(join(env.home, 'go'), '');
    await stop(served);
  }
});

// Starts in this process, so that one write of a start can fail. The Task has an image.

const diskError = (code: string): Error => Object.assign(new Error(`${code}: it failed at /a/host/path`), { code });
const NO_REVIEW = { SF_REVIEW: 'off' };
const ACTIVE = [['with an Implementer', { code: {}, extra: NO_REVIEW }, 'working'], ['of own steps alone', {}, 'running_step']] as const;

function preparing(name: string, options: Parameters<typeof world>[1], check: (run: World) => Promise<void>): void {
  test(`preparation: ${name}`, TIMEOUT, async () => {
    const run = await world([], options);
    mock.method(console, 'error', () => undefined);
    try {
      await check(run);
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
      await run.cleanup();
    }
  });
}

// The image cannot be written into the job's folder. failed runs at that moment.
function fullDisk(run: World, failed: () => void = () => {}): void {
  const { rename } = fs;
  mock.method(fs, 'rename', async (from: string, to: string) => {
    if (String(to) === join(run.jobs.attachmentsDir(APP, TICKET), '1.png')) {
      failed();
      throw diskError('ENOSPC');
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
}

const caught = (work: Promise<unknown>): Promise<{ code?: string; message: string }> => work.then(() => assert.fail('the start went on'), (error: Error) => error);
const stateIn = (event: object): string | undefined => ('state' in event ? (event.state as { to: string }).to : undefined);
const recordOf = (run: World): Promise<string> => readFile(join(run.dir, 'job.json'), 'utf8');

preparing('an image that cannot be stored ends a job of own steps alone as failed with the code of the error alone, and starts no runner', {}, async (run) => {
  fullDisk(run);
  const { code, message } = await caught(run.start());
  assert.deepEqual([code, message], ['start_failed', `${NOT_PREPARED} (ENOSPC). ${FIX_AND_RESTART}`]);
  const job = await run.job();
  assert.deepEqual([job.state, job.error], ['failed', { code, message }]);
  assert.ok(existsSync(job.worktree!));
  assert.notEqual(git(run.repo, 'branch', '--list', job.branch).trim(), '');
  assert.deepEqual(runningJobs(await run.jobs.list()), []);
  assert.deepEqual([await run.owner(), await run.prompts()], [undefined, []]);
});

preparing('an error without a system code is told without parentheses, and goes whole to the log', {}, async (run) => {
  const error = Object.assign(new Error('Cannot use /a/host/path'), { code: 'ERR_INVALID_ARG_VALUE' });
  mock.method(run.jobs, 'writeTaskCopy', () => Promise.reject(error));
  const logged = mock.method(console, 'error', () => undefined);
  assert.equal((await caught(run.start())).message, `${NOT_PREPARED}. ${FIX_AND_RESTART}`);
  assert.equal((await run.job()).error?.message, `${NOT_PREPARED}. ${FIX_AND_RESTART}`);
  assert.ok(logged.mock.calls.some(({ arguments: [first] }) => (first as unknown) === error));
});

for (const [name, options, active] of ACTIVE) {
  preparing(`a job ${name} whose active state cannot be saved ends as failed`, options, async (run) => {
    const write = run.jobs.write.bind(run.jobs);
    mock.method(run.jobs, 'write', async (job: Job) => (job.state === active ? Promise.reject(diskError('EIO')) : write(job)));
    const { code, message } = await caught(run.start());
    assert.deepEqual([code, message], ['start_failed', `${NOT_PREPARED} (EIO). ${FIX_AND_RESTART}`]);
    const { state, error } = await run.job();
    assert.deepEqual([state, error], ['failed', { code, message }]);
  });

  preparing(`an error after the active state of a job ${name} was saved goes to the caller, and the record stays`, options, async (run) => {
    const error = diskError('EIO');
    let saved: string | undefined;
    const append = run.jobs.appendEvent.bind(run.jobs);
    mock.method(run.jobs, 'appendEvent', async (...args: Parameters<typeof append>) => {
      if (stateIn(args[2]) === active) {
        saved = await recordOf(run);
        throw error;
      }
      return append(...args);
    });
    assert.equal(await caught(run.start()), error);
    assert.equal((await run.job()).state, active);
    assert.equal(await recordOf(run), saved);
  });
}

for (const [name, fails, state, writes] of [
  ['the record cannot be read', 'read', 'starting', []],
  ['the failed state cannot be saved', 'write', 'starting', ['write failed']],
  ['the event of the failed state cannot be written', 'event', 'failed', ['write failed', 'event failed']],
] as const) {
  preparing(`the caller gets the storage error when ${name}, and nothing is written again`, {}, async (run) => {
    const error = diskError('EIO');
    const seen: string[] = [];
    let recovering = false;
    const { jobs } = run;
    const [read, write, append] = [jobs.read.bind(jobs), jobs.write.bind(jobs), jobs.appendEvent.bind(jobs)];
    mock.method(jobs, 'read', async (...args: Parameters<typeof read>) => (recovering && fails === 'read' ? Promise.reject(error) : read(...args)));
    mock.method(jobs, 'write', async (job: Job) => {
      if (recovering) {
        seen.push(`write ${job.state}`);
      }
      return recovering && fails === 'write' ? Promise.reject(error) : write(job);
    });
    mock.method(jobs, 'appendEvent', async (...args: Parameters<typeof append>) => {
      if (recovering) {
        seen.push(`event ${stateIn(args[2])}`);
      }
      return recovering && fails === 'event' ? Promise.reject(error) : append(...args);
    });
    fullDisk(run, () => { recovering = true; });
    assert.equal(await caught(run.start()), error);
    recovering = false;
    assert.deepEqual([(await run.job()).state, seen], [state, writes]);
  });
}

// The save of the active state fails, and the claim is not this start's any more: change gives the record then.
function endedMeanwhile(run: World, change: (job: Job) => Job | undefined): () => string | undefined {
  const write = run.jobs.write.bind(run.jobs);
  let left: string | undefined;
  mock.method(run.jobs, 'write', async (job: Job) => {
    if (job.state !== 'working') {
      return write(job);
    }
    const next = change((await run.jobs.read(APP, TICKET))!);
    await (next === undefined ? rm(join(run.dir, 'job.json')) : write(next));
    left = next === undefined ? undefined : await recordOf(run);
    throw diskError('EIO');
  });
  return () => left;
}
const ENDED = `The job for ${APP}/${TICKET} ended while it was starting.`;

for (const [name, change] of [
  ['missing', () => undefined],
  ['replaced by a later one', (job: Job): Job => ({ ...job, created_at: new Date(Date.parse(job.created_at) + 1000).toISOString() })],
] as const) {
  preparing(`a claim found ${name} after its active state could not be saved is left as it is, and the start says that it ended`, { code: {}, extra: NO_REVIEW }, async (run) => {
    const left = endedMeanwhile(run, change);
    const { code, message } = await caught(run.start());
    assert.deepEqual([code, message], ['job_ended', ENDED]);
    assert.equal(existsSync(join(run.dir, 'job.json')) ? await recordOf(run) : undefined, left());
  });
}

preparing('a claim found ended there on a restart is left as it is, and the start also names the folder of the kept files', { code: { turns: [{ write: { 'new.txt': 'job\n' } }] }, extra: NO_REVIEW }, async (run) => {
  await run.start();
  await run.state('awaiting_review');
  await run.abort();
  const left = endedMeanwhile(run, (job) => ({ ...job, state: 'aborted' }));
  const { code, message } = await caught(run.restart(true));
  const folder = /^(.*) The files kept from the previous job are in (\S+)\.$/.exec(message);
  assert.deepEqual([code, folder?.[1]], ['job_ended', ENDED]);
  assert.equal(await readFile(join(folder![2]!, 'new.txt'), 'utf8'), 'job\n');
  assert.equal(await recordOf(run), left());
});

test('coding rules: a Start, a Restart and the queue\'s own start are refused with rules_over_budget; a file in rules_skip does not count, and then sf restart starts the job', async () => {
  const env = await newEnv('exec-rules-budget', { SF_RULES_MAX_BYTES: '100' });
  const repo = await newRepo(env, 'exec-rules-budget-repo', false);
  // AGENTS.md 52 bytes, docs/style.md 30, rules/app.md 24: docs/style.md is left out at 100.
  await putRules(env, repo);
  for (const ticket of ['K-3', 'K-4', 'K-5']) {
    await putTask(env, repo, ticket, `Rules budget ${ticket}`);
  }
  await script(env, [{ write: { 'README.md': 'hello budget\n' }, text: 'Report of iteration 1' }]);
  const message = "The rule files of app need 106 bytes and the budget is 100 (SF_RULES_MAX_BYTES). Over the budget: docs/style.md (30 bytes). Raise SF_RULES_MAX_BYTES to at least 106, or list a repository file in the workspace's rules_skip (workspaces.json) to leave it out on purpose. Fix it, then sf restart the ticket.";
  const jobs = new JobStore(env.state);
  const assertRefused = async (ticket: string): Promise<void> => {
    const job = (await jobs.read('app', ticket))!;
    assert.deepEqual([job.state, job.error], ['failed', { code: 'rules_over_budget', message }], ticket);
    await assert.rejects(stat(join(env.state, 'jobs', 'app', ticket, 'rules.md')), { code: 'ENOENT' });
    await assert.rejects(stat(join(env.home, 'fake-claude.log')), { code: 'ENOENT' });
  };
  const served = await serve(env);
  try {
    // Start.
    assert.deepEqual(await refused(served, 'start', { workspace: 'app', ticket: 'K-3' }), { code: 'rules_over_budget', message });
    await assertRefused('K-3');
    assert.equal((await runCli(env, ['rules', 'app', 'K-3'])).stdout, `The job of app/K-3 failed at Start: ${message}\n`);
    // Restart.
    const restarted = await runCli(env, ['restart', 'app', 'K-3']);
    assert.deepEqual([restarted.code, restarted.stderr], [1, `sf: ${message}\n`]);
    await assertRefused('K-3');

    // The queue's own start: each refused start is recorded, and the queue goes on with the next ticket.
    await readyCheck(env, repo, 'K-4');
    await readyCheck(env, repo, 'K-5');
    assert.equal((await runCli(env, ['queue', 'hold'])).code, 0);
    assert.equal((await runCli(env, ['queue', 'add', 'app', 'K-4'])).code, 0);
    assert.equal((await runCli(env, ['queue', 'add', 'app', 'K-5'])).code, 0);
    assert.equal((await runCli(env, ['queue', 'release'])).code, 0);
    const queue = new QueueStore(env.state, 3);
    for (const deadline = Date.now() + 20_000; (await queue.read()).errors.length < 2;) {
      assert.ok(Date.now() < deadline, 'the queue did not record both refused starts');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok((await runCli(env, ['queue', 'list'])).stdout.endsWith(['queue: empty', 'start failed:', `  app/K-4  rules_over_budget: ${message}`, `  app/K-5  rules_over_budget: ${message}`, ''].join('\n')));
    await assertRefused('K-4');
    await assertRefused('K-5');

    // rules_skip leaves docs/style.md out on purpose: sf restart starts the job.
    await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, rules_skip: ['docs/style.md'] } } }, env.config);
    const again = await runCli(env, ['restart', 'app', 'K-3']);
    assert.equal(again.code, 0, again.stderr);
    await waitFor(served, 'K-3', 'awaiting_review', 1);
    const list = JSON.parse(await readFile(join(env.state, 'jobs', 'app', 'K-3', 'rules.json'), 'utf8'));
    assert.deepEqual([list.files.map((file: { path: string }) => file.path), list.left_out, list.skipped], [['AGENTS.md', 'rules/app.md'], [], ['docs/style.md']]);
    const prompt = (await fakeLog(env))[0]!.prompt;
    assert.ok(!prompt.includes('### repository: docs/style.md'));
    assert.ok(!prompt.includes('Not included'));
  } finally {
    await stop(served);
  }
});

test('coding rules: the budget in the workspace\'s workflow file wins over a higher setting: Start and the queue\'s own start are refused with the file\'s name, sf rules names it too; raised there, with the same sf serve, Restart starts the job; a file that cannot be read is said by sf rules', async () => {
  const env = await newEnv('exec-rules-file', { SF_RULES_MAX_BYTES: '200' });
  const repo = await newRepo(env, 'exec-rules-file-repo', false);
  // The rule files need 106 bytes.
  await putRules(env, repo);
  for (const ticket of ['K-6', 'K-7']) {
    await putTask(env, repo, ticket, `Rules budget ${ticket}`);
  }
  await script(env, [{ write: { 'README.md': 'hello budget\n' }, text: 'Report of iteration 1' }]);
  const overlay = join(env.config, 'workflows', 'app.yaml');
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  const budget = (bytes: number, more = ''): Promise<void> => writeFile(overlay, `schema_version: 1\nextends: classic\nplanning:\n  rules_max_bytes: ${bytes}\n${more}`);
  await budget(100);
  const raise = "Raise planning.rules_max_bytes in workflows/app.yaml to at least 106, or list a repository file in the workspace's rules_skip (workspaces.json)";
  const message = `The rule files of app need 106 bytes and the budget is 100 (planning.rules_max_bytes in workflows/app.yaml). Over the budget: docs/style.md (30 bytes). ${raise} to leave it out on purpose. Fix it, then sf restart the ticket.`;
  const served = await serve(env);
  try {
    assert.deepEqual(await refused(served, 'start', { workspace: 'app', ticket: 'K-6' }), { code: 'rules_over_budget', message });
    const restarted = await runCli(env, ['restart', 'app', 'K-6']);
    assert.deepEqual([restarted.code, restarted.stderr], [1, `sf: ${message}\n`]);
    // The queue's own start.
    await readyCheck(env, repo, 'K-7');
    assert.equal((await runCli(env, ['queue', 'add', 'app', 'K-7'])).code, 0);
    const queue = new QueueStore(env.state, 3);
    for (const deadline = Date.now() + 20_000; (await queue.read()).errors.length < 1;) {
      assert.ok(Date.now() < deadline, 'the queue did not record the refused start');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok((await runCli(env, ['queue', 'list'])).stdout.endsWith(`start failed:\n  app/K-7  rules_over_budget: ${message}\n`));
    // sf rules: the file's budget and its name.
    const listed = await runCli(env, ['rules', 'app']);
    assert.equal(listed.code, 0, listed.stderr);
    assert.match(listed.stdout, /^Rules for app at [0-9a-f]{40} \(budget 100 bytes\):\n/);
    assert.ok(listed.stdout.endsWith(`A Start would be refused (rules_over_budget): the rule files need 106 bytes. ${raise}.\n`), listed.stdout);

    // A file that cannot be read.
    await budget(16_777_217);
    const broken = await runCli(env, ['rules', 'app']);
    assert.deepEqual([broken.code, broken.stdout, broken.stderr], [1, '', 'sf: The plan check settings of app cannot be read: workflows/app.yaml:4:3: planning.rules_max_bytes: Must be at most 16777216.\n']);

    // Raised in the file, with the same sf serve. The plan revision on without its rounds anywhere stops a plan check, not a Start.
    await budget(106, '  plan_revision: {enabled: true}\n');
    const again = await runCli(env, ['restart', 'app', 'K-6']);
    assert.equal(again.code, 0, again.stderr);
    await waitFor(served, 'K-6', 'awaiting_review', 1);
    const list = JSON.parse(await readFile(join(env.state, 'jobs', 'app', 'K-6', 'rules.json'), 'utf8'));
    assert.deepEqual([Object.keys(list), list.max_bytes, list.left_out], [['commit', 'max_bytes', 'files', 'left_out', 'skipped'], 106, []]);
  } finally {
    await stop(served);
  }
});

test('parallel jobs: three jobs of a workspace run at once in their own worktrees, a fourth queued waits for the run limit and starts by itself when one ends, say and check answer while a turn runs, the checkout is never touched', async () => {
  const env = await newEnv('parallel', { SF_MAX_JOBS: '3' });
  const repo = await newRepo(env, 'parallel-repo', true);
  for (const ticket of ['P-1', 'P-2', 'P-3', 'P-4']) {
    await putTask(env, repo, ticket, `Job ${ticket}`);
  }
  // Each job's first turn: P-1 is slow, so the others start while it runs.
  await script(env, [
    // Long enough for P-2 and P-3 to start and publish, and the check, say and queue calls, while it runs.
    { delayMs: 9000, messagesBeforeResult: 1, write: { 'one.txt': '1\n' }, text: 'one' },
    { write: { 'two.txt': '2\n' }, text: 'two' },
    { write: { 'three.txt': '3\n' }, text: 'three' },
  ]);
  const before = treeState(repo);
  const served = await serve(env);
  const worktree = (ticket: string): string => join(env.state, 'worktrees', 'app', ticket);
  await call(served, 'start', { workspace: 'app', ticket: 'P-1' });
  // Runs take their turn script in the order they start, and sf start answers before the runner
  // starts: P-1 must have taken the slow turn before P-2 starts, or a loaded machine hands it to P-2.
  await turnsStarted(env, 1);
  await call(served, 'start', { workspace: 'app', ticket: 'P-2' });
  await call(served, 'start', { workspace: 'app', ticket: 'P-3' });
  await turnsStarted(env, 3);
  // While P-1's turn runs: check and say on it answer (the message goes into the turn), the other jobs finish.
  assert.equal((await call(served, 'check', { workspace: 'app', ticket: 'P-1' })).state, 'working');
  assert.match((await runCli(env, ['say', 'app', 'P-1', 'also', 'this'])).stdout, /^state: working\nqueued: false$/m);
  // The run queue's limit (SF-071; SF_MAX_JOBS=3 its default) holds P-4 in the queue.
  await readyCheck(env, repo, 'P-4');
  assert.equal((await runCli(env, ['queue', 'add', 'app', 'P-4'])).stdout, 'position: 1\n');
  assert.match((await runCli(env, ['queue', 'list'])).stdout, /^limit: 3 jobs at once\nrunning: 3\n[\s\S]*\n {2}1\. app\/P-4\n$/);
  await waitFor(served, 'P-2', 'awaiting_review', 1);
  await waitFor(served, 'P-3', 'awaiting_review', 1);
  assert.equal((await call(served, 'check', { workspace: 'app', ticket: 'P-1' })).state, 'working');
  const one = await waitFor(served, 'P-1', 'awaiting_review', 1);
  assert.match(one.report, /^also this\none\n/);
  for (const [ticket, file] of [['P-1', 'one.txt'], ['P-2', 'two.txt'], ['P-3', 'three.txt']] as const) {
    assert.ok((await stat(join(worktree(ticket), file))).isFile(), ticket);
    assert.equal(git(worktree(ticket), 'rev-parse', '--abbrev-ref', 'HEAD').trim(), `${ticket}-job-${ticket.toLowerCase()}`);
  }
  assert.equal(treeState(repo), before);
  // One run each: the message is told in P-1's.
  const { runs, told } = await toldLog(env);
  assert.deepEqual(new Set(runs.map((entry) => entry.cwd)), new Set([worktree('P-1'), worktree('P-2'), worktree('P-3')]));
  assert.deepEqual(told, [{ told: 'also this', sessionId: runs.find((entry) => entry.cwd === worktree('P-1'))!.sessionId }]);
  // Each job has its own session.
  assert.deepEqual([runs.length, new Set(runs.map((entry) => entry.sessionId)).size], [3, 3]);
  // A job ending frees a slot; an abort without discard leaves its worktree and prints its path.
  const aborted = await runCli(env, ['abort', 'app', 'P-3']);
  assert.equal(aborted.code, 0, aborted.stderr);
  assert.match(aborted.stdout, new RegExp(`^state: aborted\\nbranch: P-3-job-p-3\\ndiscarded: false\\nworktree: ${worktree('P-3')}\\nThe branch and its worktree are left as they are: ${worktree('P-3')}$`, 'm'));
  assert.ok((await stat(join(worktree('P-3'), 'three.txt'))).isFile());
  assert.equal(git(repo, 'branch', '--list', 'P-3-job-p-3').replace(/^[+* ]+/, '').trim(), 'P-3-job-p-3');
  // The slot P-3 freed: the queue starts P-4 by itself.
  const jobs = new JobStore(env.state);
  for (const deadline = Date.now() + 20_000; (await jobs.read('app', 'P-4')) === undefined;) {
    assert.ok(Date.now() < deadline, 'P-4 did not start');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.notEqual((await jobs.read('app', 'P-4'))!.state, 'failed');
  assert.match((await runCli(env, ['queue', 'list'])).stdout, /\nqueue: empty\n$/);
  // A stale worktree directory of a ticket makes the next start worktree_exists. That start made nothing, so its reset leaves the directory.
  assert.equal((await runCli(env, ['reset', 'app', 'P-3'])).code, 0);
  assert.equal((await runCli(env, ['abort', 'app', 'P-2'])).code, 0);
  await assert.rejects(stat(worktree('P-3')), { code: 'ENOENT' });
  await mkdir(worktree('P-3'), { recursive: true });
  git(repo, 'branch', '-q', '-D', 'P-3-job-p-3');
  const stale = await refused(served, 'start', { workspace: 'app', ticket: 'P-3' });
  assert.equal(stale.code, 'worktree_exists');
  assert.equal((await call(served, 'check', { workspace: 'app', ticket: 'P-3' })).state, 'failed');
  await new Promise((resolve) => setTimeout(resolve, 1_000)); // The name of an archive holds its second.
  const left = await runCli(env, ['reset', 'app', 'P-3']);
  assert.equal(left.code, 0, left.stderr);
  assert.match(left.stdout, /^nothing_made: true\nThe job had made no worktree and no branch; what stands in their place is untouched\.$/m);
  assert.ok((await stat(worktree('P-3'))).isDirectory());
  await rm(worktree('P-3'), { recursive: true });
  await stop(served);
});

test('the queue\'s own start counts the running jobs of every workspace against max_running (job_limit); a paused job and the jobs that wait for the user do not count', async () => {
  const env = await newEnv('queued-limit');
  const repo = await newRepo(env, 'queued-limit-repo', false);
  await putTask(env, repo, 'L-1', 'Limited');
  const jobs = new JobStore(env.state);
  const at = new Date().toISOString();
  const record = (workspace: string, ticket: string, state: JobState): Job => ({
    workspace, ticket, branch: `${ticket}-b`, base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, state, worktree: null, prepared_commit: null,
    iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, mr: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false, created_at: at, updated_at: at,
  });
  for (const [workspace, ticket, state] of [['app', 'X-1', 'working'], ['web', 'X-2', 'awaiting_review'], ['app', 'X-3', 'paused'], ['app', 'X-4', 'needs_human'], ['app', 'X-5', 'ready_for_human_review'], ['app', 'X-6', 'pushed']] as const) {
    await jobs.write(record(workspace, ticket, state));
  }
  const store = new QueueStore(env.state, 3);
  await store.write({ ...(await store.read()), max_running: 2 });
  const config = loadConfig({ SF_STATE_DIR: env.state, SF_CLAUDE: FAKE });
  const execution = new Execution(config, (name) => resolveWorkspace(name, env.config), undefined, undefined, { maxRunning: async () => (await store.read()).max_running });
  await assert.rejects(execution.start('app', 'L-1', { queued: true }), { code: 'job_limit', message: '2 jobs run (X-1 working, X-2 awaiting_review); the limit is 2.' });
  assert.equal(await jobs.read('app', 'L-1'), undefined);
  await jobs.write(record('web', 'X-2', 'starting'));
  await store.write({ ...(await store.read()), max_running: 1 });
  await assert.rejects(execution.start('app', 'L-1', { queued: true }), { code: 'job_limit', message: '2 jobs run (X-1 working, X-2 starting); the limit is 1.' });
});

test('usage limit (SF-072): a parked job counts against max_running for the queue\'s own start; limitReset re-reads the job under the lock: one no longer parked, parked again or already marked is skipped; under wait it is marked reset_seen', async () => {
  const env = await newEnv('limit-reset');
  const repo = await newRepo(env, 'limit-reset-repo', false);
  await putTask(env, repo, 'L-9', 'Limited');
  const jobs = new JobStore(env.state);
  const at = new Date(Date.now() - 60_000).toISOString();
  const record = (ticket: string, state: JobState, parkedAt = at): Job => ({
    engine: 'workflow',
    workspace: 'app', ticket, branch: `${ticket}-b`, base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, state, worktree: null, prepared_commit: null,
    iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, mr: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false, created_at: at, updated_at: at,
    ...(state === 'waiting_limit' ? { paused: { from: 'working' as const, step: 'turn' as const, at: parkedAt }, limit: { provider: 'claude' as const, resets_at: at } } : {}),
  });
  await jobs.write(record('L-1', 'waiting_limit'));
  await jobs.write(record('L-2', 'aborted'));
  await jobs.write(record('L-3', 'waiting_limit', new Date().toISOString()));
  const store = new QueueStore(env.state, 3);
  await store.write({ ...(await store.read()), max_running: 2 });
  const config = loadConfig({ SF_STATE_DIR: env.state, SF_CLAUDE: FAKE });
  const execution = new Execution(config, (name) => resolveWorkspace(name, env.config), undefined, undefined, { maxRunning: async () => (await store.read()).max_running, launch: runnerLauncher(processEnv(env)) });
  await assert.rejects(execution.start('app', 'L-9', { queued: true }), { code: 'job_limit', message: '2 jobs run (L-1 waiting_limit, L-3 waiting_limit); the limit is 2.' });
  assert.equal(await execution.limitReset('app', 'L-2', at, true), 'skipped');
  assert.equal(await execution.limitReset('app', 'L-3', at, true), 'skipped', 'parked again since the queue saw it');
  assert.equal(await execution.limitReset('app', 'L-1', at, false), 'waiting');
  const marked = (await jobs.read('app', 'L-1'))!;
  assert.deepEqual([marked.state, marked.limit?.reset_seen, typeof marked.limit?.notified_at, marked.paused?.at], ['waiting_limit', true, 'string', at]);
  assert.equal(await execution.limitReset('app', 'L-1', at, true), 'skipped', 'already handled under wait');
  // Restartable and resumable: the refusals name waiting_limit.
  await assert.rejects(execution.resumePaused('app', 'L-2'), { code: 'invalid_state', message: 'sf resume needs paused or waiting_limit; the job is aborted.' });
  await assert.rejects(execution.say('app', 'L-1', 'hello'), { code: 'invalid_state', message: 'The job waits for the usage limit to reset. Resume the job with sf resume app L-1.' });
  await assert.rejects(execution.pause('app', 'L-1'), { code: 'invalid_state', message: 'sf pause needs working or awaiting_review; the job is waiting_limit.' });
});

test('queue and limits: say during a turn, iteration_limit, base_not_found, branch_exists, abort --discard removes the worktree and the branch', async () => {
  const env = await newEnv('limits', { SF_MAX_ITERATIONS: '1' });
  const repo = await newRepo(env, 'limits-repo', false, null);
  for (const [ticket, title, base] of [['Q-1', 'First'], ['Q-2', 'Second'], ['Q-3', 'Third', 'nope'], ['Q-4', 'Fourth']] as const) {
    await putTask(env, repo, ticket, title, base);
  }
  await script(env, [{ messagesBeforeResult: 1, write: { 'a.txt': '1\n' }, text: 'first turn' }, { text: 'fixed' }, { text: 'continued' }, { write: { 'q4.txt': 'q\n' } }]);
  const served = await serve(env);
  const worktree = join(env.state, 'worktrees', 'app', 'Q-1');

  await call(served, 'start', { workspace: 'app', ticket: 'Q-1' });
  const said = await runCli(env, ['say', 'app', 'Q-1', 'also', 'do', 'this']);
  assert.equal(said.code, 0, said.stderr);
  assert.match(said.stdout, /^state: working\nqueued: false$/m);

  // The message goes into the running turn: one run, one session, one iteration, whose Report is the answer to it.
  const first = await waitFor(served, 'Q-1', 'awaiting_review', 1);
  assert.match(first.report, /^also do this\nfirst turn\n/);
  const { runs, told } = await toldLog(env);
  assert.deepEqual(runs.map((entry) => entry.prompt), [await jobPrompt(env, '/implement .software-factory/Q-1.md', 'Q-1', 1)]);
  assert.ok(runs[0]!.prompt.includes(FACTORY_PROMPT_RULES.split('\n')[1]!));
  assert.deepEqual(told, [{ told: 'also do this', sessionId: runs[0]!.sessionId }]);

  // SF_MAX_ITERATIONS=1: the message did not count; the second Fix is a round without progress and is not made.
  await call(served, 'request_fix', { workspace: 'app', ticket: 'Q-1', content: 'first' });
  const fixed = await waitFor(served, 'Q-1', 'awaiting_review', 2);
  const human = await call(served, 'request_fix', { workspace: 'app', ticket: 'Q-1', content: 'more' });
  assert.deepEqual([human.state, human.error], ['needs_human', { code: 'iteration_limit', message: iterationLimitMessage(1, 1, { open: 2, raised: 1, reopened: 0, progress: false, least: 1 }, 2, true) }]);
  // needs_human still returns the last Report and Patch.
  assert.deepEqual([human.report, human.patch.sha256], [fixed.report, fixed.patch.sha256]);
  assert.equal((await readFile(join(repo, '.software-factory', 'Q-1.md'), 'utf8')).match(/^## Fix /gm)?.length, 1);

  // sf say continues a needs_human job; its turn end publishes a new iteration.
  assert.match((await runCli(env, ['say', 'app', 'Q-1', 'go', 'on'])).stdout, /^state: working\nqueued: false$/m);
  const continued = await waitFor(served, 'Q-1', 'awaiting_review', 3);
  assert.equal(continued.error, undefined);
  assert.match(continued.report, /^continued\n/);
  // The message is that turn's own prompt, with the findings of the Fix held back and the rules, and the turn resumes the session.
  const last = (await toldLog(env)).runs.at(-1)!;
  const held = "The factory held back Fix 2 at the Fix round limit. Fix these findings unless the message above says otherwise, and answer each in the Report's `## Fix 2 items` table, as for a Fix section:";
  assert.equal(last.prompt, await jobPrompt(env, `go on\n\n${held}\n- [R1, major] \`README.md\`: first Expected: As asked.\n- [R2, major] \`README.md\`: more Expected: As asked.`, 'Q-1', 3));
  assert.ok(last.argv.includes(`--resume=${runs[0]!.sessionId}`));
  assert.equal((await refused(served, 'start', { workspace: 'app', ticket: 'Q-1' })).code, 'job_exists');

  // abort --discard: the worktree and the branch go; the checkout and its files stay.
  const discarded = await runCli(env, ['abort', 'app', 'Q-1', '--discard']);
  assert.equal(discarded.code, 0, discarded.stderr);
  assert.match(discarded.stdout, /^state: aborted\nbranch: Q-1-first\ndiscarded: true\nworktree: null$/m);
  await assert.rejects(stat(worktree), { code: 'ENOENT' });
  assert.equal(git(repo, 'branch', '--list', 'Q-1-first'), '');
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main');
  assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=all').replace(/^\?\? \.software-factory\/.*\n/gm, ''), '');

  assert.equal((await refused(served, 'start', { workspace: 'app', ticket: 'Q-3' })).code, 'base_not_found');
  assert.equal((await call(served, 'check', { workspace: 'app', ticket: 'Q-3' })).state, 'failed');
  git(repo, 'branch', 'Q-4-fourth');
  assert.equal((await refused(served, 'start', { workspace: 'app', ticket: 'Q-4' })).code, 'branch_exists');
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main');
  // A failed job is archived by the next start of the same ticket.
  git(repo, 'branch', '-q', '-D', 'Q-4-fourth');
  assert.equal((await call(served, 'start', { workspace: 'app', ticket: 'Q-4' })).state, 'working');
  await waitFor(served, 'Q-4', 'awaiting_review', 1);
  const archived = (await readdir(join(env.state, 'jobs', 'app'))).filter((name) => name.startsWith('Q-4.'));
  assert.equal(archived.length, 1);
  assert.equal(JSON.parse(await readFile(join(env.state, 'jobs', 'app', archived[0]!, 'job.json'), 'utf8')).state, 'failed');
  assert.match((await runCli(env, ['status'])).stdout, /\napp\s+Q-4\s+awaiting_review/);
  await stop(served);
  assert.equal((await runCli(env, ['say', 'app', 'Q-4', 'hello'])).stderr, 'sf: sf serve is not running.\n');
});
