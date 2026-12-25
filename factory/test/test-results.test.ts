// The unified results of the command steps (src/review-results.ts commandResult,
// src/execution/test-result-hooks.ts) and their output evidence (src/result-evidence.ts): the
// mapping of a test or e2e record (pass, failure, timeout before a later unavailable, unavailability,
// reuse) and of a merge check's runs (each ending, a refusal after the last pass, a refusal before
// any run); host paths withheld from reasons; the log's byte bound, its first whole line and its
// redaction at the cut; the write protocol (one folder per attempt, the log before the result under
// the same id, retries apart, a redaction that cannot be built, a log or a result that cannot be
// written, a linked evidence folder); the evidence read and its refusals; and, through sf serve, a
// run on the merge with test_merged and a reuse, their classic records and MR text unchanged. Then
// the command proof of a tests or e2e result and the workflow readers
// (src/execution/workflow-command-adapters.ts): every projection of readCommandCheck, the exact
// attempt read (readCommandAttempt) and a reuse's source, legacy, malformed and mismatched proof,
// a result or an attachment that cannot be written, an Accept that leaves the result as it was, and
// the evidence check's order, links, missing files and a quiet pass.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import { attachCommandResult, attachmentGapLine, type CommandRun, commandOutcome, MergeCheckShadow, mergeRunOutcome, recordCommandRun } from '../src/execution/test-result-hooks.js';
import { type AttemptRef, type Check, checkCommandEvidence, type CommandCheck, readCommandCheck, readFloor, reusedSource } from '../src/execution/workflow-command-adapters.js';
import { type Job, JobStore } from '../src/jobs.js';
import type { MergeCheck, MergeCheckRun } from '../src/merge-check.js';
import { Redactor, WITHHELD_LINE } from '../src/redact.js';
import { saveRegistry } from '../src/registry.js';
import { type E2eArtifacts, MAX_SCREENSHOT_BYTES, PNG_SIGNATURE, SETUP_FAILED } from '../src/e2e-artifacts.js';
import { evidenceBytes, evidenceLimit, lastBytes, logText, MAX_EVIDENCE_BYTES, OutputTail, recordCommandResult } from '../src/result-evidence.js';
import { commandClassic, jobCommandResult, jobReviewResults, readCommandAttempt, resultGapLine, resultPath, writeResultAt } from '../src/review-result-store.js';
import { type CommandOutcome, type CommandProof, commandResult, parseResult, type ReviewResult, safeReason } from '../src/review-results.js';
import type { TestsRecord } from '../src/test-command.js';
import { call, type Env, git, newEnv, newRepo, putTask, runCli, script, serve, stop, waitFor, wholeFlow } from './support/harness.js';

wholeFlow();

const SECRET = 'fake-secret-value-0123456789';
const HOME = '/home/someone';
const scrub = new Redactor({ cwd: '/wt/T-1', env: { ANTHROPIC_FAKE_SECRET: SECRET }, home: HOME });
const START = '2026-12-11T10:15:00.123Z';
const END = '2026-12-11T10:16:30.623Z';

const record = (extra: Partial<TestsRecord> = {}): TestsRecord => ({
  command: 'npm test', started_at: START, ended_at: END, duration_ms: 90_500, exit_code: 0, timed_out: false, outcome: 'passed', output: '', output_truncated: false, ...extra,
});
const outcome = (status: CommandOutcome['status'], reason: string | null, classicReason: string | null = null, reusedFrom: number | null = null): CommandOutcome => ({ status, reason, classicReason, reusedFrom });

test('a test or e2e record: passed is pass, a failure fail with how, a timeout fail with its own reason even once a later check said unavailable, unavailable needs_human, a reuse names its iteration', () => {
  assert.deepEqual(commandOutcome(record()), outcome('pass', null));
  assert.deepEqual(commandOutcome(record({ outcome: 'failed', exit_code: 1 })), outcome('fail', 'exit 1'));
  assert.deepEqual(commandOutcome(record({ outcome: 'failed', exit_code: null, timed_out: true, duration_ms: 1000 })), outcome('fail', 'timed out after 1 s'));
  // The e2e step's port check after a timeout: unavailable for the classic step, a timeout here; the classic reason stays as context.
  const port = '127.0.0.1:9 stopped answering during the run';
  assert.deepEqual(commandOutcome(record({ outcome: 'unavailable', exit_code: null, timed_out: true, duration_ms: 61_000, reason: port })), outcome('fail', 'timed out after 1 min 1 s', port));
  const missing = 'the command was not found (exit 127)';
  assert.deepEqual(commandOutcome(record({ outcome: 'unavailable', exit_code: 127, reason: missing })), outcome('needs_human', missing, missing));
  assert.deepEqual(commandOutcome(record({ outcome: 'unavailable', exit_code: null })), outcome('needs_human', 'the command could not run'));
  const changed = 'the test run changed .claude: the factory does not let a test run change .git, .claude, .mcp.json or .codex';
  assert.deepEqual(commandOutcome(record({ outcome: 'failed', reason: changed })), outcome('fail', changed, changed));
  assert.deepEqual(commandOutcome(record({ duration_ms: 0, reused: { iteration: 1, started_at: START, duration_ms: 5 } })), outcome('pass', null, null, 1));
});

const run = (extra: Partial<MergeCheckRun>): MergeCheckRun => ({ base_commit: 'b'.repeat(40), head_commit: 'h'.repeat(40), outcome: 'failed', duration_ms: 10, ...extra });

test('a merge check run by its ending: pass unless the check was refused after its last pass; setup and unavailability need a human; every other ending fails with the failure\'s first line', () => {
  const moving = new FactoryError('mr_check_failed', 'The change was checked, but the base main keeps moving on origin; merge again.');
  const passed = run({ outcome: 'passed', ending: 'passed' });
  assert.deepEqual(mergeRunOutcome(passed, false, moving), outcome('pass', null));
  assert.deepEqual(mergeRunOutcome(passed, true, undefined), outcome('pass', null));
  assert.deepEqual(mergeRunOutcome(passed, true, moving), outcome('fail', moving.message));
  assert.deepEqual(mergeRunOutcome(run({ outcome: 'passed', ending: 'passed', reused: { iteration: 2, started_at: START, duration_ms: 3 } }), true, undefined), outcome('pass', null, null, 2));
  const fetchFailed = new FactoryError('fetch_failed', 'git fetch failed: exit 128\nfatal: no origin');
  assert.deepEqual(mergeRunOutcome(passed, true, fetchFailed), outcome('fail', 'git fetch failed: exit 128'));
  assert.deepEqual(mergeRunOutcome(run({ outcome: 'conflict', ending: 'conflict', failure: 'T-1 conflicts with it in README.md' }), true, undefined), outcome('fail', 'T-1 conflicts with it in README.md'));
  assert.deepEqual(mergeRunOutcome(run({ ending: 'merge_failed', failure: 'the merge failed: git merge exited 128\nfatal: x' }), true, undefined), outcome('fail', 'the merge failed: git merge exited 128'));
  assert.deepEqual(mergeRunOutcome(run({ ending: 'merge_timeout', failure: 'the merge did not finish within 2 min' }), true, undefined), outcome('fail', 'the merge did not finish within 2 min'));
  assert.deepEqual(mergeRunOutcome(run({ ending: 'setup_failed', failure: 'the sandbox could not be built: no registry' }), true, undefined), outcome('needs_human', 'the sandbox could not be built: no registry'));
  const missing = 'the command was not found (exit 127)';
  assert.deepEqual(mergeRunOutcome(run({ ending: 'unavailable', failure: `\`x\` could not run (${missing}):\nsh: x: not found`, command_reason: missing }), true, undefined),
    outcome('needs_human', `\`x\` could not run (${missing})`, missing));
  assert.deepEqual(mergeRunOutcome(run({ ending: 'command_failed', failure: '`npm test` failed (exit 1):\nnot ok 1\nnot ok 2' }), true, undefined), outcome('fail', '`npm test` failed (exit 1)'));
  assert.deepEqual(mergeRunOutcome(run({ outcome: 'timed_out', ending: 'timeout', failure: '`npm test` failed (timed out after 3 s):\nwaiting', timeout_reason: 'timed out after 3 s' }), true, undefined), outcome('fail', 'timed out after 3 s'));
  // A timeout first, even where the command's own reason leads the failure's text.
  const changed = 'the test run changed .claude: the factory does not let a test run change .git, .claude, .mcp.json or .codex';
  assert.deepEqual(mergeRunOutcome(run({ outcome: 'timed_out', ending: 'timeout', failure: `\`npm test\` failed (${changed})`, command_reason: changed, timeout_reason: 'timed out after 3 s' }), true, undefined),
    outcome('fail', 'timed out after 3 s', changed));
  const left = "the check's worktree /state/worktrees/app/.merge-check-T-1-0123456789ab could not be removed: busy";
  const removal = mergeRunOutcome(run({ ending: 'removal_failed', failure: left }), true, undefined);
  assert.deepEqual(removal, outcome('fail', left));
  // Stored, the host path is withheld.
  assert.equal(commandResult('merge_check', 1, removal, { evidence: [], omissions: [] }, { startedAt: START, endedAt: END }, scrub, 'a').reason, "the check's worktree [path withheld] could not be removed: busy");
});

test('a reason as kept: redacted, each token that leads out of the repository withheld whatever wraps it, relative paths and the spacing kept; no redaction keeps no reason', () => {
  assert.equal(safeReason(`cannot open '/home/x/a.txt': denied, see ~/notes, ../up, src/a.ts, C:\\x\\y, (/abs/p) and \`--root=/srv/x\`; key ${SECRET}`, scrub),
    'cannot open [path withheld] denied, see [path withheld] [path withheld] src/a.ts, [path withheld] [path withheld] and [path withheld] key [redacted]');
  assert.equal(safeReason('a\n  /x\tb ./src/b.ts', scrub), 'a\n  [path withheld]\tb ./src/b.ts');
  assert.equal(safeReason('exit 1', scrub), 'exit 1');
  // Punctuation before a path, or a path after a token's first ":" or "=", still withholds it; a relative path and a port stay.
  assert.equal(safeReason('a ,/home/user/private b :~/private c ;/etc/x c;/etc/x d path:/srv/y e !?../up f ./src/a.ts:12 g 127.0.0.1:9', scrub),
    'a [path withheld] b [path withheld] c [path withheld] [path withheld] d [path withheld] e [path withheld] f ./src/a.ts:12 g 127.0.0.1:9');
  const punctuated = commandResult('tests', 1, outcome('fail', 'failed at ,/home/user/private', 'read :~/private'), { evidence: [], omissions: [] }, { startedAt: START, endedAt: END }, scrub, 'a');
  assert.deepEqual([punctuated.reason, punctuated.classic_reason], ['failed at [path withheld]', 'read [path withheld]']);
  // Any punctuation before a path, or between a word and a path, ends the word: | # ( > & * $ ^ and the like.
  const others = ['|/home/user/private', '#~/private', 'foo(/home/x)', '2>/home/x', '&/srv/a', '*/etc', '$~/x', '^../up', '"(C:\\Users\\x)"', '«/opt/y»'];
  assert.equal(safeReason(`at ${others.join(' and ')} with src/a.ts`, scrub), `at ${others.map(() => '[path withheld]').join(' and ')} with src/a.ts`);
  const anyPunctuation = commandResult('e2e', 1, outcome('fail', `failed: ${others[0]!}`, `seen in ${others[3]!}`), { evidence: [], omissions: [] }, { startedAt: START, endedAt: END }, scrub, 'a');
  assert.deepEqual([anyPunctuation.reason, anyPunctuation.classic_reason], ['failed: [path withheld]', 'seen in [path withheld]']);
  // A path that starts with a redacted value is still withheld whole.
  const host = new Redactor({ cwd: '/wt', env: { FAKE_HOST_DIR: '/var/host-tmp' }, home: HOME });
  assert.equal(host.freeText('/var/host-tmp/sf-x/state'), '[redacted]/sf-x/state');
  assert.equal(safeReason("folder /var/host-tmp/sf-x/state missing: mkdir '/var/host-tmp/sf-x'", host), 'folder [path withheld] missing: mkdir [path withheld]');
  const kept = commandResult('tests', 2, outcome('fail', 'failed in /tmp/run', 'failed in /tmp/run'), { evidence: [], omissions: [] }, { startedAt: START, endedAt: END }, scrub, '20261211T101500123Z-0a1b2c3d');
  assert.deepEqual([kept.step, kept.iteration, kept.status, kept.reason, kept.classic_reason, kept.findings, kept.metrics.seconds, kept.metrics.role, kept.metrics.model], ['tests', 2, 'fail', 'failed in [path withheld]', 'failed in [path withheld]', [], 90.5, 'only', null]);
  const none = commandResult('tests', 2, outcome('fail', 'exit 1', 'x'), { evidence: [], omissions: [{ kind: 'log', reason: 'redaction unavailable' }] }, { startedAt: START, endedAt: END }, undefined, 'a');
  assert.deepEqual([none.reason, none.classic_reason, none.omissions], [null, null, [{ kind: 'log', reason: 'redaction unavailable' }]]);
});

// Pushes text into a tail in chunks of size bytes (a character may be split).
function tailOf(text: string | Buffer, size = 1000): OutputTail {
  const tail = new OutputTail();
  const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
  for (let at = 0; at < bytes.length; at += size) {
    tail.push(bytes.subarray(at, at + size));
  }
  return tail;
}

const validUtf8 = (bytes: Buffer): boolean => Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);

test('the log\'s bound: at most 256 KiB of the output\'s end, from its first whole line, in whole UTF-8 characters; a short output whole; an exact line boundary keeps that line', () => {
  assert.deepEqual(tailOf('one\ntwo\n').bytes(), { bytes: Buffer.from('one\ntwo\n'), cut: false });
  const line = `${'é'.repeat(100)}\n`;
  const many = line.repeat(2000);
  const kept = tailOf(many, 999).bytes();
  assert.equal(kept.cut, true);
  assert.ok(kept.bytes.length <= MAX_EVIDENCE_BYTES && kept.bytes.length > MAX_EVIDENCE_BYTES - Buffer.byteLength(line), String(kept.bytes.length));
  assert.ok(validUtf8(kept.bytes));
  assert.ok(many.endsWith(kept.bytes.toString('utf8')));
  assert.ok(kept.bytes.toString('utf8').startsWith(line));
  // One line longer than the bound, with no line break: all of it is the partial first line, so nothing is kept.
  assert.deepEqual(tailOf('é'.repeat(200_000), 7).bytes(), { bytes: Buffer.alloc(0), cut: true });
  assert.deepEqual(lastBytes(Buffer.from('x'.repeat(MAX_EVIDENCE_BYTES + 1))), { bytes: Buffer.alloc(0), cut: true });
  // The bytes before the kept ones end with an LF: the first kept line is whole and stays.
  const body = `${'a'.repeat(MAX_EVIDENCE_BYTES - 1)}\n`;
  assert.deepEqual(lastBytes(Buffer.from(`xy\n${body}`)), { bytes: Buffer.from(body), cut: true });
  const exact = tailOf(Buffer.concat([Buffer.from('xy\n'), Buffer.from(body)]), 3).bytes();
  assert.equal(exact.cut, true);
  assert.equal(exact.bytes.toString('utf8'), body);
  // One byte more before it: that line is partial and goes.
  assert.equal(lastBytes(Buffer.from(`xy\nz${body}`)).bytes.length, 0);
});

test('the log\'s redaction runs after the cut: a secret cut at the start goes with its partial line, a whole one is [redacted]; a line that shows a home dotfile is replaced', () => {
  // The cut falls 15 bytes into the first line, inside the secret (bytes 5 to 33 of it).
  const first = `head ${SECRET} tail\n`;
  const last = `last ${SECRET}\n`;
  const middle = `${'k'.repeat(MAX_EVIDENCE_BYTES + 15 - Buffer.byteLength(first) - Buffer.byteLength(last) - 1)}\n`;
  const text = logText(tailOf(first + middle + last), scrub)!;
  assert.equal(text.cut, true);
  assert.ok(text.text.startsWith('kkk'), text.text.slice(0, 40));
  assert.ok(text.text.endsWith('last [redacted]\n'));
  assert.equal(text.text.includes('0123456789'), false);
  assert.ok(Buffer.byteLength(text.text) <= MAX_EVIDENCE_BYTES);
  assert.deepEqual(logText(tailOf(`ok\n\u001b[31mred\u001b[0m\r\n${SECRET}\n`), scrub), { text: 'ok\nred\n[redacted]\n', cut: false });
  // A private key whose BEGIN marker falls before the cut: the tail is [redacted] up to the key's END
  // marker; the output after it stays. A whole key in the tail is [redacted] by the redaction.
  // The markers, made of their parts: five dashes, the word, the key's kind, five dashes.
  const marker = (word: 'BEGIN' | 'END'): string => `${'-'.repeat(5)}${word} ${['PRIVATE', 'KEY'].join(' ')}${'-'.repeat(5)}\n`;
  const begin = marker('BEGIN');
  const body = Array.from({ length: 30 }, (_, n) => `${`KEYLINE${String(n).padStart(2, '0')}`.padEnd(64, 'Q')}\n`).join('');
  const keyEnd = marker('END');
  const key = `${begin}${body}${keyEnd}`;
  const after = 'after the key\n';
  // The output of a key that starts with beginLine, then after and a filler, cut 10 lines into the key's body, mid-line.
  const cutInKey = (beginLine: string): string => {
    const into = Buffer.byteLength(beginLine) + 65 * 10 + 7;
    const head = `${beginLine}${body}${keyEnd}${after}`;
    return `${head}${'f'.repeat(MAX_EVIDENCE_BYTES + into - Buffer.byteLength(head) - 1)}\n`;
  };
  const keyed = logText(tailOf(cutInKey(begin)), scrub)!;
  assert.equal(keyed.cut, true);
  assert.ok(keyed.text.startsWith(`[redacted]\n${after}fff`), keyed.text.slice(0, 80));
  assert.equal(/KEYLINE|PRIVATE KEY|QQQQ/u.test(keyed.text), false);
  assert.deepEqual(logText(tailOf(`before\n${key}${after}`), scrub), { text: `before\n[redacted]\n${after}`, cut: false });
  // A key interrupted before its END marker, its BEGIN marker before the cut: the whole tail is the
  // key's, [redacted], whether the BEGIN marker went with the bytes let go (small chunks, the marker
  // itself split across them) or with the partial line the cut left out.
  const longBody = `${'KEYLINE'.padEnd(64, 'Q')}\n`.repeat(Math.ceil((MAX_EVIDENCE_BYTES + 5000) / 65));
  for (const size of [7, 1000, 1 << 20]) {
    const interrupted = logText(tailOf(`start\n${begin}${longBody}`, size), scrub)!;
    assert.deepEqual(interrupted, { text: '[redacted]', cut: true }, String(size));
  }
  // The same key interrupted, then a new run printing after it only: the key's lines are [redacted].
  const resumed = logText(tailOf(`${begin}${longBody}${keyEnd}later output\n`, 7), scrub)!;
  assert.deepEqual(resumed, { text: '[redacted]\nlater output\n', cut: true });
  // A BEGIN marker as the output shows it, with a colour sequence inside it or a NUL in it, read as
  // cleanOutput reads it: before the tail, with the key cut off (no END marker) and with its END
  // marker in the tail. The END marker may carry a sequence too.
  for (const marked of ['-----BEGIN \u001b[31mPRIVATE KEY\u001b[0m-----\n', '-----BEGIN PRIV\0ATE KEY-----\n']) {
    for (const size of [7, 4096]) {
      assert.deepEqual(logText(tailOf(`start\n${marked}${longBody}`, size), scrub), { text: '[redacted]', cut: true }, JSON.stringify([marked, size]));
      const ended = logText(tailOf(cutInKey(marked), size), scrub)!;
      assert.ok(ended.text.startsWith(`[redacted]\n${after}fff`), JSON.stringify([marked, size, ended.text.slice(0, 60)]));
      assert.equal(/KEYLINE|QQQQ/u.test(ended.text), false);
    }
  }
  const colouredEnd = logText(tailOf(`${begin}${longBody}-----END \u001b[1mPRIVATE\u001b[0m KEY-----\nlater output\n`, 4096), scrub)!;
  assert.deepEqual(colouredEnd, { text: '[redacted]\nlater output\n', cut: true });
  // A marker split across two chunks, and an escape sequence inside a marker split across two
  // chunks: each found once, whether the second chunk is let go (three chunks) or held (two).
  for (const [first, second] of [['start\n-----BEGIN PRIV', 'ATE KEY-----\n'], ['start\n-----BEGIN \u001b[3', '1mPRIVATE KEY-----\n'], ['start\n-----BEGIN PRIVATE KEY\0-', '----\n']] as const) {
    const split = new OutputTail();
    split.push(Buffer.from(first, 'latin1'));
    split.push(Buffer.from(second + longBody, 'latin1'));
    assert.deepEqual(split.bytes(), { bytes: Buffer.from('[redacted]'), cut: true }, JSON.stringify(first));
    const three = new OutputTail();
    three.push(Buffer.from(first, 'latin1'));
    three.push(Buffer.from(second, 'latin1'));
    three.push(Buffer.from(longBody, 'latin1'));
    assert.deepEqual(three.bytes(), { bytes: Buffer.from('[redacted]'), cut: true }, JSON.stringify(first));
  }
  // A marker that was let go with its END is not read again from the carry: the tail after it stays.
  const closedEarly = new OutputTail();
  closedEarly.push(Buffer.from(`start\n${begin}`));
  closedEarly.push(Buffer.from(`${body}${keyEnd}`));
  closedEarly.push(Buffer.from('line of output\n'.repeat(Math.ceil(MAX_EVIDENCE_BYTES / 15) + 10)));
  assert.ok(closedEarly.bytes().bytes.toString('utf8').startsWith('line of output\n'));
  // A key closed before the cut leaves the output after it as it is.
  const closed = logText(tailOf(`${key}${'line of output\n'.repeat(Math.ceil(MAX_EVIDENCE_BYTES / 15) + 10)}`, 7), scrub)!;
  assert.equal(closed.cut, true);
  assert.ok(closed.text.startsWith('line of output\n') && Buffer.byteLength(closed.text) > MAX_EVIDENCE_BYTES - 15, String(Buffer.byteLength(closed.text)));

  // One overlong line with no line break, cut inside a secret: no suffix of the secret is kept.
  // The cut falls 36 bytes in: 15 bytes into the secret, which starts at byte 21.
  const single = `${'p'.repeat(20)} ${SECRET} ${'q'.repeat(MAX_EVIDENCE_BYTES - 14)}`;
  assert.equal(Buffer.byteLength(single) - MAX_EVIDENCE_BYTES, 21 + 15);
  const cutInside = logText(tailOf(single, 4096), scrub)!;
  assert.deepEqual(cutInside, { text: '', cut: true });
  assert.equal(cutInside.text.includes(SECRET.slice(15)), false);
  // A line that shows a home dotfile is replaced; a whole private key block after it is [redacted] as before.
  assert.deepEqual(logText(tailOf(`cat ${HOME}/.ssh/id_rsa\n-----BEGIN\n`), scrub), { text: `${WITHHELD_LINE}\n-----BEGIN\n`, cut: false, withheld: 1 });
  assert.deepEqual(logText(tailOf(`cat ${HOME}/.ssh/id_rsa\n${key}`), scrub), { text: `${WITHHELD_LINE}\n[redacted]\n`, cut: false, withheld: 1 });
  assert.equal(scrub.withholds(`${HOME}/.codex/auth.json`), true);
  assert.equal(scrub.withholds('/wt/T-1/src/a.ts'), false);
});

// A state directory with job app/T-1 on iteration iteration.
async function stateWith(iteration = 1): Promise<{ dir: string; jobs: JobStore; jobDir: string; job: Job }> {
  const dir = await mkdtemp(join(tmpdir(), 'sf-test-results-'));
  const jobs = new JobStore(dir);
  const jobDir = jobs.dir('app', 'T-1');
  await mkdir(jobDir, { recursive: true });
  const job = { workspace: 'app', ticket: 'T-1', iteration, worktree: '/wt/T-1' } as Job;
  return { dir, jobs, jobDir, job };
}

const site = (dir: string) => ({ workspace: 'app', ticket: 'T-1', stateDir: dir, cwd: '/wt/T-1' });

// Records one tests attempt of iteration 1 from classic with output; returns the gap lines logged.
async function recordTests(dir: string, jobDir: string, classic: TestsRecord, output: string | undefined, redactor: () => Promise<Redactor> = async () => scrub): Promise<string[]> {
  const gaps: string[] = [];
  await recordCommandResult(site(dir), { step: 'tests', jobDir, iteration: 1, startedAt: classic.started_at, output: output === undefined ? undefined : tailOf(output) },
    (s, id, files) => commandResult('tests', 1, commandOutcome(classic), files, { startedAt: classic.started_at, endedAt: classic.ended_at }, s, id), { log: (line) => gaps.push(line), redactor });
  return gaps;
}

const testsResults = async (jobs: JobStore, job: Job): Promise<ReviewResult[]> => (await jobReviewResults(jobs, job)).filter((result) => result.step === 'tests');

test('a tests run whose lines name home files keeps its log: exactly those lines replaced, the others redacted as before, the note counting them; an environment dump or a redaction across a line break is withheld whole', async () => {
  // Lines that name ~/.codex and ~/.ssh, the short way and by the absolute path, and the other lines.
  const named = ['✔ refuses ~/.codex/auth.json (1 ms)', `✔ refuses ${HOME}/.ssh/id_rsa`, 'reads $HOME/.local/state/x', `cat ${HOME}/.codex/config.toml`, '✔ ~/.ssh/config is never read', '~/.ssh/known_hosts'];
  const others = ['✔ reads the config (3 ms)', `token ${SECRET} in the output`, 'ok 12 - a path of the worktree /wt/T-1/src/a.ts', '', 'ℹ pass 12', `${WITHHELD_LINE} as a test name`];
  const lines = [named[5]!, others[0]!, named[0]!, others[1]!, named[1]!, named[2]!, others[2]!, named[3]!, others[3]!, named[4]!, others[4]!, others[5]!];
  const output = `${lines.join('\n')}\n`;
  // Withheld whole until now, line by line it is only the named ones.
  assert.equal(scrub.withholds(output), true);
  assert.deepEqual(lines.map((line) => scrub.withholds(line)), lines.map((line) => named.includes(line)));
  const kept = logText(tailOf(output), scrub)!;
  assert.deepEqual(kept, { text: `${lines.map((line) => (named.includes(line) ? WITHHELD_LINE : scrub.freeText(line))).join('\n')}\n`, cut: false, withheld: named.length });
  assert.equal(kept.text.split('\n')[1], '✔ reads the config (3 ms)');
  assert.equal(kept.text.split('\n')[3], 'token [redacted] in the output');
  // Nothing withheld until now is in it: no named line, no secret, no line and no whole the redactor withholds.
  assert.ok(named.every((line) => !kept.text.includes(line)) && !kept.text.includes(SECRET) && !kept.text.includes(HOME) && !kept.text.includes('~/.'));
  assert.equal(scrub.withholds(kept.text), false);
  assert.ok(kept.text.split('\n').every((line) => !scrub.withholds(line)));

  // An environment dump is withheld whole, with or without lines that name home files.
  assert.equal(logText(tailOf('ok\nALPHA=1\nexport BETA=2\ndeclare -x GAMMA=3\n'), scrub), undefined);
  assert.equal(logText(tailOf(`~/.ssh/config\nALPHA=1\nBETA=2\nGAMMA=${HOME}/.codex/auth.json\n`), scrub), undefined);
  // A match of the redaction across a line break that runs into a replaced line is withheld whole: the
  // replaced line could leave the rest of it unmatched.
  const begin = `${'-'.repeat(5)}BEGIN OPENSSH ${['PRIVATE', 'KEY'].join(' ')}${'-'.repeat(5)}`;
  const end = `${'-'.repeat(5)}END OPENSSH ${['PRIVATE', 'KEY'].join(' ')}${'-'.repeat(5)}`;
  const keyBody = 'b3BlbnNzaC1rZXktdjEAAAAA';
  assert.equal(logText(tailOf(`${HOME}/.ssh/id_ed25519: ${begin}\n${keyBody}\n${end}\n`), scrub), undefined);
  assert.equal(logText(tailOf(`${begin}\n${keyBody}\n${end} read from ~/.ssh/id_ed25519\n`), scrub), undefined);
  // The same after an earlier replacement on a line before it moved the replaced line (a secret shorter as [redacted]).
  assert.equal(logText(tailOf(`token ${SECRET}\n~/.ssh/config ${begin}\n${keyBody}\n${end}\n`), scrub), undefined);
  const multi = new Redactor({ cwd: '/wt/T-1', env: { FAKE_SPLIT_VALUE: 'first-half-0123\nsecond-half-4567' }, home: HOME });
  assert.equal(logText(tailOf('~/.ssh/config first-half-0123\nsecond-half-4567\n'), multi), undefined);
  assert.equal(logText(tailOf('first-half-0123\nsecond-half-4567 ~/.ssh/config\n'), multi), undefined);
  assert.equal(multi.freeText('second-half-4567'), 'second-half-4567', 'the second half alone would not be redacted');
  // One that touches no replaced line is redacted as before, the replaced lines kept as the marker: a
  // whole private key below a line that names ~/.ssh, a secret with a line break in it, and both after
  // a replacement that moved the lines.
  assert.deepEqual(logText(tailOf(`~/.ssh/config\n${begin}\n${keyBody}\n${end}\nafter the key\n`), scrub), { text: `${WITHHELD_LINE}\n[redacted]\nafter the key\n`, cut: false, withheld: 1 });
  assert.deepEqual(logText(tailOf(`${begin}\n${keyBody}\n${end}\n~/.ssh/config\n`), scrub), { text: `[redacted]\n${WITHHELD_LINE}\n`, cut: false, withheld: 1 });
  assert.deepEqual(logText(tailOf('~/.ssh/config\nfirst-half-0123\nsecond-half-4567\nok\n'), multi), { text: `${WITHHELD_LINE}\n[redacted]\nok\n`, cut: false, withheld: 1 });
  assert.deepEqual(logText(tailOf(`token ${SECRET}\n~/.ssh/config\n${begin}\n${keyBody}\n${end}\n~/.codex/auth.json\n`), scrub),
    { text: `token [redacted]\n${WITHHELD_LINE}\n[redacted]\n${WITHHELD_LINE}\n`, cut: false, withheld: 2 });
  // A log the redaction makes longer than the bound (each marker longer than its line, each 8-character
  // value longer as [redacted]): the note counts only the replaced lines the bound kept, never a line of
  // the output that reads as the marker.
  const grow = new Redactor({ cwd: '/wt/T-1', env: { FAKE_EIGHT_CHARS: 'abcdefgh' }, home: HOME });
  const atBound = (head: string, tail: string): string => {
    const values = 'abcdefgh\n'.repeat(1000);
    const pad = `${'p'.repeat(MAX_EVIDENCE_BYTES - Buffer.byteLength(head + values + tail) - 1)}\n`;
    const output = `${head}${values}${pad}${tail}`;
    assert.equal(Buffer.byteLength(output), MAX_EVIDENCE_BYTES);
    return output;
  };
  const literal = `${WITHHELD_LINE}\n`;
  const dropped = logText(tailOf(atBound('~/.s/a\n~/.s/b\n~/.s/c\n', literal.repeat(3)), 4096), grow)!;
  assert.equal(dropped.cut, true);
  assert.ok(dropped.text.endsWith(`${'p'.repeat(10)}\n${literal.repeat(3)}`) && !dropped.text.startsWith(WITHHELD_LINE), dropped.text.slice(0, 40));
  assert.equal(dropped.withheld, undefined);
  const some = logText(tailOf(atBound('~/.s/a\n~/.s/b\n~/.s/c\n', `~/.s/d\n${literal}~/.s/e\n`), 4096), grow)!;
  assert.equal(some.cut, true);
  assert.ok(some.text.endsWith(literal.repeat(3)));
  assert.equal(some.withheld, 2);
  // Recorded, the note says so: nothing withheld among the lines kept, or two.
  const bounded = await stateWith();
  try {
    assert.deepEqual(await recordTests(bounded.dir, bounded.jobDir, record(), atBound('~/.s/a\n', literal.repeat(3)), async () => grow), []);
    assert.deepEqual(await recordTests(bounded.dir, bounded.jobDir, record({ started_at: END }), atBound('~/.s/a\n', `~/.s/d\n${literal}~/.s/e\n`), async () => grow), []);
    const [none, two] = await testsResults(bounded.jobs, bounded.job);
    assert.equal(none!.evidence[0]!.note, `the last ${MAX_EVIDENCE_BYTES / 1024} KiB of the command's combined stdout and stderr, from its first whole line, redacted`);
    assert.equal(two!.evidence[0]!.note, `the last ${MAX_EVIDENCE_BYTES / 1024} KiB of the command's combined stdout and stderr, from its first whole line, redacted; 2 lines withheld: they name a file of the home`);
  } finally {
    await rm(bounded.dir, { recursive: true, force: true });
  }
  // A line with spaces and a newline-free path of the home with spaces in it, and the first and the last line.
  assert.deepEqual(logText(tailOf(`cat '${HOME}/.my dir/a b.txt'\nmiddle\n~/.ssh/a`), scrub), { text: `${WITHHELD_LINE}\nmiddle\n${WITHHELD_LINE}`, cut: false, withheld: 2 });

  // Recorded: the log is the evidence, its note says how many lines were withheld.
  const { dir, jobs, jobDir, job } = await stateWith();
  try {
    assert.deepEqual(await recordTests(dir, jobDir, record(), output), []);
    assert.deepEqual(await recordTests(dir, jobDir, record({ started_at: END }), `ok\n${named[0]}\n`), []);
    const [many, one] = await testsResults(jobs, job);
    assert.deepEqual([many!.status, many!.omissions, many!.evidence.length], ['pass', [], 1]);
    assert.equal(many!.evidence[0]!.note, `the command's combined stdout and stderr, redacted; ${named.length} lines withheld: they name a file of the home`);
    assert.equal(one!.evidence[0]!.note, "the command's combined stdout and stderr, redacted; 1 line withheld: it names a file of the home");
    assert.equal((await evidenceBytes(jobDir, many!, many!.evidence[0]!.path))?.toString('utf8'), kept.text);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a recorded attempt: its log in evidence/tests/<attempt>/ first, mode 0600, its result under the same attempt; two runs of one iteration keep their own attempts and logs; no output keeps no log', async () => {
  const { dir, jobs, jobDir, job } = await stateWith();
  try {
    assert.deepEqual(await recordTests(dir, jobDir, record({ outcome: 'failed', exit_code: 1 }), `first run\n${SECRET}\n`), []);
    assert.deepEqual(await recordTests(dir, jobDir, record({ started_at: END, ended_at: END }), 'second run\n'), []);
    assert.deepEqual(await recordTests(dir, jobDir, record({ started_at: '2026-12-11T10:17:00.000Z' }), undefined), []);
    const results = await testsResults(jobs, job);
    assert.deepEqual(results.map((result) => [result.status, result.reason, result.evidence.length, result.omissions]), [['fail', 'exit 1', 1, []], ['pass', null, 1, []], ['pass', null, 0, []]]);
    const logs: string[] = [];
    for (const result of results.slice(0, 2)) {
      const [entry] = result.evidence;
      assert.deepEqual([entry!.kind, entry!.path, entry!.producer, entry!.note], ['log', `evidence/tests/${result.attempt}/output.log`, 'tests', "the command's combined stdout and stderr, redacted"]);
      assert.ok(Number.isFinite(Date.parse(entry!.created_at)));
      const file = join(jobDir, entry!.path);
      assert.equal((await stat(file)).mode & 0o777, 0o600);
      assert.equal((await stat(resultPath(join(jobDir, 'tests-1.json'), result.attempt))).mode & 0o777, 0o600);
      logs.push(await readFile(file, 'utf8'));
      assert.deepEqual(await evidenceBytes(jobDir, result, entry!.path), await readFile(file));
    }
    assert.deepEqual(logs, ['first run\n[redacted]\n', 'second run\n']);
    assert.notEqual(results[0]!.attempt, results[1]!.attempt);
    // Every attempt claimed its own folder, the one without output too; that one holds no log.
    assert.deepEqual((await readdir(join(jobDir, 'evidence', 'tests'))).sort(), results.map((result) => result.attempt).sort());
    assert.deepEqual(await readdir(join(jobDir, 'evidence', 'tests', results[2]!.attempt)), []);
    // A result's name is never replaced: the same attempt again is EEXIST, the file as it was.
    const path = resultPath(join(jobDir, 'tests-1.json'), results[0]!.attempt);
    const before = await readFile(path, 'utf8');
    await assert.rejects(writeResultAt(join(jobDir, 'tests-1.json'), { ...results[0]!, status: 'pass' }), { code: 'EEXIST' });
    assert.equal(await readFile(path, 'utf8'), before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a test command that ran and printed nothing keeps an empty log, cited as its evidence and readable back', async () => {
  const { dir, jobs, jobDir, job } = await stateWith();
  try {
    assert.deepEqual(await recordTests(dir, jobDir, record(), ''), []);
    const [result] = await testsResults(jobs, job);
    assert.deepEqual([result!.status, result!.omissions, result!.evidence.map((entry) => [entry.kind, entry.path])], ['pass', [], [['log', `evidence/tests/${result!.attempt}/output.log`]]]);
    assert.equal(await readFile(join(jobDir, result!.evidence[0]!.path), 'utf8'), '');
    assert.deepEqual(await evidenceBytes(jobDir, result!, result!.evidence[0]!.path), Buffer.alloc(0));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('two records of the same start at once: each claims its own attempt, and each result lists only its own log', async () => {
  const { dir, jobs, jobDir, job } = await stateWith();
  try {
    const outputs = Array.from({ length: 6 }, (_, n) => `run ${n}\n`);
    await Promise.all(outputs.map((output) => recordTests(dir, jobDir, record(), output)));
    const results = await testsResults(jobs, job);
    assert.equal(new Set(results.map((result) => result.attempt)).size, outputs.length);
    const logs = await Promise.all(results.map(async (result) => {
      assert.equal(result.evidence.length, 1);
      assert.ok(result.evidence[0]!.path.startsWith(`evidence/tests/${result.attempt}/`));
      return readFile(join(jobDir, result.evidence[0]!.path), 'utf8');
    }));
    assert.deepEqual(logs.sort(), outputs);
    assert.equal((await readdir(join(jobDir, 'evidence', 'tests'))).length, outputs.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a redaction that cannot be built: the result still written, reasons null, no log, the omission says so; an output withheld is omitted with its reason', async () => {
  const { dir, jobs, jobDir, job } = await stateWith();
  try {
    assert.deepEqual(await recordTests(dir, jobDir, record({ outcome: 'failed', exit_code: 2, reason: 'in /tmp/x' }), 'output\n', async () => {
      throw new Error('Regular expression too large');
    }), []);
    assert.deepEqual(await recordTests(dir, jobDir, record({ started_at: END }), `ALPHA=1\nBETA=2\nGAMMA=${HOME}/.ssh/id_rsa\n`), []);
    const [failed, withheld] = await testsResults(jobs, job);
    assert.deepEqual([failed!.status, failed!.reason, failed!.classic_reason, failed!.evidence, failed!.omissions], ['fail', null, null, [], [{ kind: 'log', reason: 'redaction unavailable' }]]);
    assert.deepEqual([withheld!.status, withheld!.evidence, withheld!.omissions], ['pass', [], [{ kind: 'log', reason: 'output withheld' }]]);
    // Each under the id its folder claimed, which holds no file.
    for (const result of [failed!, withheld!]) {
      assert.deepEqual(await readdir(join(jobDir, 'evidence', 'tests', result.attempt)), []);
    }
    assert.equal((await readdir(join(jobDir, 'evidence', 'tests'))).length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an attempt whose folder cannot be claimed (unwritable, or a linked evidence folder) records nothing and logs one gap line; a result that cannot be written takes its log with it and logs one gap line', { skip: process.getuid?.() === 0 ? 'root writes anywhere' : false }, async () => {
  const { dir, jobs, jobDir, job } = await stateWith();
  const gap = resultGapLine({ workspace: 'app', ticket: 'T-1' }, 'tests');
  try {
    // An evidence folder that takes no new attempt: no claim, so no result under an unclaimed id.
    await mkdir(join(jobDir, 'evidence', 'tests'), { recursive: true });
    await chmod(join(jobDir, 'evidence', 'tests'), 0o500);
    let unclaimed: string[];
    try {
      unclaimed = await recordTests(dir, jobDir, record(), 'kept nowhere\n');
    } finally {
      await chmod(join(jobDir, 'evidence', 'tests'), 0o700);
    }
    assert.deepEqual(unclaimed, [gap]);
    assert.deepEqual(await testsResults(jobs, job), []);
    assert.deepEqual(await readdir(join(jobDir, 'evidence', 'tests')), []);
    assert.deepEqual((await readdir(jobDir)).filter((name) => name.includes('.result-')), []);

    // A job directory that takes no new file: the log is written in its own folder, the result
    // is not, and the folder goes.
    await chmod(jobDir, 0o500);
    let gaps: string[];
    try {
      gaps = await recordTests(dir, jobDir, record({ started_at: END }), 'lost with its result\n');
    } finally {
      await chmod(jobDir, 0o700);
    }
    assert.deepEqual(gaps, [gap]);
    assert.deepEqual(await readdir(join(jobDir, 'evidence', 'tests')), []);
    assert.deepEqual(await testsResults(jobs, job), []);

    // evidence/ a link out of the job: nothing is written through it, and no result.
    const outside = await mkdtemp(join(tmpdir(), 'sf-test-results-outside-'));
    await rm(join(jobDir, 'evidence'), { recursive: true });
    await symlink(outside, join(jobDir, 'evidence'));
    assert.deepEqual(await recordTests(dir, jobDir, record({ started_at: '2026-12-11T10:20:00.000Z' }), 'not through a link\n'), [gap]);
    assert.deepEqual(await readdir(outside), []);
    assert.deepEqual(await testsResults(jobs, job), []);
    await rm(outside, { recursive: true, force: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the evidence read: only the file its result lists, a regular file of at most 256 KiB in the attempt\'s own folder; unlisted, climbing, linked, oversized, stale and malformed are refused', async () => {
  const { dir, jobs, jobDir, job } = await stateWith(2);
  try {
    await recordTests(dir, jobDir, record(), 'the log\n');
    const [result] = await testsResults(jobs, job);
    const path = result!.evidence[0]!.path;
    const folder = join(jobDir, 'evidence', 'tests', result!.attempt);
    assert.equal((await jobCommandResult(jobs, job, result!.attempt, path))?.attempt, result!.attempt);
    assert.equal(await jobCommandResult(jobs, job, result!.attempt, `evidence/tests/${result!.attempt}/other.log`), undefined);
    assert.equal((await evidenceBytes(jobDir, result!, path))?.toString('utf8'), 'the log\n');
    await writeFile(join(folder, 'other.log'), 'not listed\n');
    assert.equal(await evidenceBytes(jobDir, result!, `evidence/tests/${result!.attempt}/other.log`), undefined);
    // A result that lists more than it may (written by hand) still serves nothing outside its folder.
    for (const listed of [`evidence/tests/${result!.attempt}/../x/output.log`, 'evidence/tests/output.log', `evidence/tests/${result!.attempt}/.hidden`, `evidence/tests/${result!.attempt}/`]) {
      assert.equal(await evidenceBytes(jobDir, { ...result!, evidence: [{ ...result!.evidence[0]!, path: listed }] }, listed), undefined, listed);
    }
    // Stale: a result of an iteration past the job's is not read back.
    assert.equal(await jobCommandResult(jobs, { ...job, iteration: 0 }, result!.attempt, path), undefined);
    assert.equal(await jobCommandResult(jobs, job, 'not-an-attempt', path), undefined);
    // A link in place of the log, and in place of the attempt's folder.
    const elsewhere = join(dir, 'elsewhere.log');
    await writeFile(elsewhere, 'outside the job\n');
    await rename(join(folder, 'output.log'), join(folder, 'kept.log'));
    await symlink(elsewhere, join(folder, 'output.log'));
    assert.equal(await evidenceBytes(jobDir, result!, path), undefined);
    await rm(join(folder, 'output.log'));
    await rename(join(folder, 'kept.log'), join(folder, 'output.log'));
    await rename(folder, `${folder}-real`);
    await symlink(`${folder}-real`, folder);
    assert.equal(await evidenceBytes(jobDir, result!, path), undefined);
    await rm(folder);
    await rename(`${folder}-real`, folder);
    assert.equal((await evidenceBytes(jobDir, result!, path))?.toString('utf8'), 'the log\n');
    // A folder in place of the file, and a file past the bound.
    await rm(join(folder, 'output.log'));
    await mkdir(join(folder, 'output.log'));
    assert.equal(await evidenceBytes(jobDir, result!, path), undefined);
    await rm(join(folder, 'output.log'), { recursive: true });
    await writeFile(join(folder, 'output.log'), Buffer.alloc(MAX_EVIDENCE_BYTES + 1, 0x61));
    assert.equal(await evidenceBytes(jobDir, result!, path), undefined);
    await writeFile(join(folder, 'output.log'), Buffer.alloc(MAX_EVIDENCE_BYTES, 0x61));
    assert.equal((await evidenceBytes(jobDir, result!, path))?.length, MAX_EVIDENCE_BYTES);
    // A malformed sidecar beside it is left out; the valid one still reads.
    await writeFile(join(jobDir, 'tests-1.result-20261211T101500000Z-ffffffff.json'), '{"schema_version": 1');
    await writeFile(join(jobDir, 'e2e-1.result-20261211T101500001Z-fffffffe.json'), JSON.stringify({ ...result!, step: 'e2e', attempt: '20261211T101500001Z-fffffffe', evidence: [{ ...result!.evidence[0]!, path: '../job.json' }] }));
    assert.deepEqual((await jobReviewResults(jobs, job)).map((each) => each.attempt), [result!.attempt]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// A PNG of size bytes: the signature, then pixels of fill.
const png = (size: number, fill = 0x5a): Buffer => Buffer.concat([PNG_SIGNATURE, Buffer.alloc(size - PNG_SIGNATURE.length, fill)]);

// Records one e2e attempt of iteration 1 with output and the runner's report artifacts; returns the gap lines logged.
async function recordE2e(dir: string, jobDir: string, classic: TestsRecord, output: string, artifacts: E2eArtifacts | undefined, redactor: () => Promise<Redactor> = async () => scrub): Promise<string[]> {
  const gaps: string[] = [];
  await recordCommandResult(site(dir), { step: 'e2e', jobDir, iteration: 1, startedAt: classic.started_at, output: tailOf(output), artifacts },
    (s, id, files) => commandResult('e2e', 1, commandOutcome(classic), files, { startedAt: classic.started_at, endedAt: classic.ended_at }, s, id), { log: (line) => gaps.push(line), redactor });
  return gaps;
}

const e2eResults = async (jobs: JobStore, job: Job): Promise<ReviewResult[]> => (await jobReviewResults(jobs, job)).filter((result) => result.step === 'e2e');

test('an e2e attempt with its runner\'s report: the log, the redacted summary and each screenshot byte for byte under its position, 0600, in its own folder; its exclusions on the result; the omissions; the status as the classic record\'s', async () => {
  const { dir, jobs, jobDir, job } = await stateWith();
  try {
    const first = png(4096, 0x01);
    const third = png(MAX_SCREENSHOT_BYTES, 0xff);
    const artifacts: E2eArtifacts = {
      summary: `2 failing\n${SECRET}\n`,
      screenshots: [{ index: 1, spec: `login.cy.ts › ${SECRET}`, png: first }, { index: 2, spec: `${HOME}/.ssh/id_rsa`, png: png(64) }, { index: 3, spec: 'form.cy.ts', png: third }],
      exclusions: ['known.cy.ts'],
      omissions: [{ kind: 'screenshot', reason: 'unsafe path' }],
    };
    assert.deepEqual(await recordE2e(dir, jobDir, record({ outcome: 'failed', exit_code: 1 }), 'e2e output\n', artifacts), []);
    const [result] = await e2eResults(jobs, job);
    const folder = `evidence/e2e/${result!.attempt}/`;
    assert.deepEqual([result!.status, result!.reason, result!.exclusions], ['fail', 'exit 1', ['known.cy.ts']]);
    assert.deepEqual(result!.evidence.map((entry) => [entry.kind, entry.path, entry.note, entry.producer]), [
      ['log', `${folder}output.log`, "the command's combined stdout and stderr, redacted", 'e2e'],
      ['summary', `${folder}summary.txt`, 'e2e run summary', 'e2e'],
      ['screenshot', `${folder}failed-1.png`, 'login.cy.ts › [redacted]', 'e2e'],
      ['screenshot', `${folder}failed-3.png`, 'form.cy.ts', 'e2e'],
    ]);
    assert.deepEqual(result!.omissions, [{ kind: 'screenshot', reason: 'unsafe path' }, { kind: 'screenshot', reason: 'output withheld' }]);
    for (const entry of result!.evidence) {
      assert.ok(Number.isFinite(Date.parse(entry.created_at)));
      assert.equal((await stat(join(jobDir, entry.path))).mode & 0o777, 0o600);
    }
    assert.equal(await readFile(join(jobDir, folder, 'summary.txt'), 'utf8'), '2 failing\n[redacted]\n');
    assert.deepEqual(await readFile(join(jobDir, folder, 'failed-1.png')), first);
    assert.deepEqual(await readFile(join(jobDir, folder, 'failed-3.png')), third);
    assert.deepEqual((await readdir(join(jobDir, folder))).sort(), ['failed-1.png', 'failed-3.png', 'output.log', 'summary.txt']);
    // Nothing of the report is stored unredacted: not the spec, not the summary, not in the result.
    const sidecar = (await readdir(jobDir)).find((name) => name.startsWith('e2e-1.result-'))!;
    assert.equal((await readFile(join(jobDir, sidecar), 'utf8')).includes(SECRET), false);
    // The evidence read: the screenshot at its 2 MiB bound, the summary as text.
    assert.deepEqual(await evidenceBytes(jobDir, result!, `${folder}failed-3.png`), third);
    assert.equal((await evidenceBytes(jobDir, result!, `${folder}summary.txt`))?.toString('utf8'), '2 failing\n[redacted]\n');

    // A pass with exclusions stays pass; a run that reported nothing keeps its log only.
    assert.deepEqual(await recordE2e(dir, jobDir, record({ started_at: END }), 'passed\n', { screenshots: [], exclusions: ['a', 'b'], omissions: [] }), []);
    assert.deepEqual(await recordE2e(dir, jobDir, record({ started_at: '2026-12-11T10:17:00.000Z' }), 'legacy\n', { screenshots: [], omissions: [] }), []);
    assert.deepEqual(await recordE2e(dir, jobDir, record({ started_at: '2026-12-11T10:18:00.000Z' }), 'no artifacts\n', undefined), []);
    const [, passed, legacy, none] = await e2eResults(jobs, job);
    assert.deepEqual([passed!.status, passed!.exclusions, passed!.evidence.map((entry) => entry.kind), passed!.omissions], ['pass', ['a', 'b'], ['log'], []]);
    for (const each of [legacy!, none!]) {
      assert.deepEqual([each.status, 'exclusions' in each, each.evidence.map((entry) => entry.kind), each.omissions], ['pass', false, ['log'], []]);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an e2e attempt\'s report without a redaction keeps none of it, each with its omission; a folder that could not be set up is one artifacts omission', async () => {
  const { dir, jobs, jobDir, job } = await stateWith();
  try {
    const artifacts: E2eArtifacts = { summary: 's\n', screenshots: [{ index: 1, spec: 'a', png: png(64) }], exclusions: ['x'], omissions: [] };
    assert.deepEqual(await recordE2e(dir, jobDir, record(), 'output\n', artifacts, async () => {
      throw new Error('Regular expression too large');
    }), []);
    assert.deepEqual(await recordE2e(dir, jobDir, record({ started_at: END }), 'output\n', SETUP_FAILED), []);
    const [unredacted, setup] = await e2eResults(jobs, job);
    assert.deepEqual([unredacted!.status, unredacted!.evidence, 'exclusions' in unredacted!, unredacted!.omissions], ['pass', [], false, [
      { kind: 'log', reason: 'redaction unavailable' }, { kind: 'summary', reason: 'redaction unavailable' }, { kind: 'screenshot', reason: 'redaction unavailable' }, { kind: 'exclusions', reason: 'redaction unavailable' },
    ]]);
    assert.deepEqual(await readdir(join(jobDir, 'evidence', 'e2e', unredacted!.attempt)), []);
    assert.deepEqual([setup!.status, setup!.evidence.map((entry) => entry.kind), setup!.omissions], ['pass', ['log'], [{ kind: 'artifacts', reason: 'write failed' }]]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the evidence read of a screenshot: at most 2 MiB, one byte past refused; a log or summary still at most 256 KiB', async () => {
  const { dir, jobs, jobDir, job } = await stateWith();
  try {
    await recordE2e(dir, jobDir, record(), 'log\n', { summary: 'sum\n', screenshots: [{ index: 1, spec: 's', png: png(64) }], omissions: [] });
    const [result] = await e2eResults(jobs, job);
    const folder = join(jobDir, 'evidence', 'e2e', result!.attempt);
    const shot = `evidence/e2e/${result!.attempt}/failed-1.png`;
    const summary = `evidence/e2e/${result!.attempt}/summary.txt`;
    await writeFile(join(folder, 'failed-1.png'), png(MAX_SCREENSHOT_BYTES + 1));
    assert.equal(await evidenceBytes(jobDir, result!, shot), undefined);
    await writeFile(join(folder, 'failed-1.png'), png(MAX_SCREENSHOT_BYTES));
    assert.equal((await evidenceBytes(jobDir, result!, shot))?.length, MAX_SCREENSHOT_BYTES);
    await writeFile(join(folder, 'summary.txt'), Buffer.alloc(MAX_EVIDENCE_BYTES + 1, 0x61));
    assert.equal(await evidenceBytes(jobDir, result!, summary), undefined);
    await writeFile(join(folder, 'summary.txt'), Buffer.alloc(MAX_EVIDENCE_BYTES, 0x61));
    assert.equal((await evidenceBytes(jobDir, result!, summary))?.length, MAX_EVIDENCE_BYTES);
    // A link in place of the screenshot is refused.
    await rm(join(folder, 'failed-1.png'));
    await symlink(join(folder, 'summary.txt'), join(folder, 'failed-1.png'));
    assert.equal(await evidenceBytes(jobDir, result!, shot), undefined);
    assert.equal(evidenceLimit('screenshot'), MAX_SCREENSHOT_BYTES);
    assert.equal(evidenceLimit('log'), MAX_EVIDENCE_BYTES);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('two steps that claimed the same attempt id apart: each log is read through the result that lists it', async () => {
  const { dir, jobs, jobDir, job } = await stateWith();
  try {
    const attempt = '20261211T101500123Z-0a1b2c3d';
    for (const step of ['tests', 'e2e'] as const) {
      const folder = join(jobDir, 'evidence', step, attempt);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'output.log'), `${step} log\n`);
      const files = { evidence: [{ kind: 'log' as const, path: `evidence/${step}/${attempt}/output.log`, note: 'n', producer: step, created_at: END }], omissions: [] };
      await writeResultAt(commandClassic(jobDir, step, 1), commandResult(step, 1, outcome('pass', null), files, { startedAt: START, endedAt: END }, scrub, attempt));
    }
    for (const step of ['tests', 'e2e'] as const) {
      const path = `evidence/${step}/${attempt}/output.log`;
      const result = await jobCommandResult(jobs, job, attempt, path);
      assert.equal(result?.step, step);
      assert.equal((await evidenceBytes(jobDir, result!, path))?.toString('utf8'), `${step} log\n`);
    }
    assert.equal(await jobCommandResult(jobs, job, attempt, `evidence/merge_check/${attempt}/output.log`), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a merge check\'s shadow: one attempt per run with its own worktree\'s log, the last pass failed by the refusal after it; a refusal before any run is one failure without a log; a cancelled check none', async () => {
  const { dir, jobs, jobDir, job } = await stateWith(2);
  try {
    // Each round is redacted against its own worktree, here under a dot folder of the home: a path
    // of the other round's worktree is a home dotfile to it (its line withheld), its own is not.
    const [one, two, three] = [1, 2, 3].map((n) => join(homedir(), '.sf-results-wt', `.merge-check-T-1-00000000000${n}`));
    const shadow = new MergeCheckShadow();
    // Rounds a few ms apart, as runs are: their attempts sort by start.
    const later = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
    shadow.onRound(one!)(Buffer.from(`round one passed, then saw ${two!}\n`));
    await later();
    shadow.onRound(two!)(Buffer.from(`round two passed in ${two!}\n`));
    await later();
    shadow.onRound(three!)(Buffer.from('round three passed\n'));
    const refusal = new FactoryError('mr_check_failed', 'The change was checked, but the base main keeps moving on origin; merge again.');
    const passed = run({ outcome: 'passed', ending: 'passed' });
    const check: MergeCheck = { outcome: 'failed', base_commit: 'b'.repeat(40), duration_ms: 20, runs: [passed, passed, passed], refusal };
    await shadow.record(jobs, job, check);
    const results = (await jobReviewResults(jobs, job)).filter((result) => result.step === 'merge_check');
    assert.deepEqual(results.map((result) => [result.iteration, result.status, result.reason, result.evidence.length, result.omissions]), [
      [2, 'pass', null, 1, []], [2, 'pass', null, 1, []], [2, 'fail', refusal.message, 1, []],
    ]);
    const logs = await Promise.all(results.map(async (result) => readFile(join(jobDir, result.evidence[0]!.path), 'utf8')));
    assert.deepEqual(logs, [`${WITHHELD_LINE}\n`, `round two passed in ${two!}\n`, 'round three passed\n']);
    assert.match(results[0]!.evidence[0]!.note, /; 1 line withheld: it names a file of the home$/);
    assert.ok(results.every((result) => result.evidence[0]!.path === `evidence/merge_check/${result.attempt}/output.log`));
    assert.equal((await readdir(jobDir)).filter((name) => name.startsWith('merge-check-2.result-')).length, 3);

    const before = new MergeCheckShadow();
    const fetchFailed = new FactoryError('fetch_failed', 'git fetch origin did not finish within 2 min; nothing was merged.');
    await before.record(jobs, job, { outcome: 'failed', base_commit: null, duration_ms: 5, runs: [], refusal: fetchFailed });
    const cancelled = new MergeCheckShadow();
    cancelled.onRound('/wt/x')(Buffer.from('cut short\n'));
    await cancelled.record(jobs, job, { outcome: 'aborted', base_commit: null, duration_ms: 5, runs: [run({ outcome: 'aborted' })], refusal: new FactoryError('runner_stopping', 'cancelled') });
    const all = (await jobReviewResults(jobs, job)).filter((result) => result.step === 'merge_check');
    assert.equal(all.length, 4);
    const early = all.find((result) => !results.some((each) => each.attempt === result.attempt))!;
    assert.deepEqual([early.status, early.reason, early.evidence, early.omissions], ['fail', fetchFailed.message, [], []]);
    // A merge check proves no command: none of its results carries a command proof.
    assert.deepEqual(all.filter((result) => Object.hasOwn(result, 'command_proof')), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Through sf serve: workspace app with an origin and its registry entry.
async function flowEnv(name: string, entry: Record<string, unknown>): Promise<{ env: Env; repo: string }> {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, true);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, ...entry } } }, env.config);
  await putTask(env, repo, 'T-1', 'Change README');
  return { env, repo };
}

const MR_TEXT = [
  'feat(T-1): Change the README', '',
  '## What', 'Changes the README.', '## Why', 'The ticket asks for it.', '## How', 'One line.', '## Why the change', 'Readers need it.',
  '## Special things to note', '- None.', '## Change outline', '- README.md', '## Testing', 'Not checked: nothing to run.', '## Screenshots', 'N/A',
  '## Checklist', '- [x] Branch name', '- [x] Target branch', '',
].join('\n');

const flowResults = async (env: Env): Promise<ReviewResult[]> => {
  const jobs = new JobStore(env.state);
  const job = (await jobs.read('app', 'T-1'))!;
  return jobReviewResults(jobs, job);
};

test('through sf serve with test_merged and a moved target: the run on the merge is one pass with its log, read in the merge\'s worktree; the record and the MR text as before, no evidence in them', async () => {
  const { env, repo } = await flowEnv('results-merged', { test_command: 'echo merged run ok' });
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': MR_TEXT }, text: 'prepared' }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await saveRegistry({ workspaces: { app: { read_checkout: repo, test_command: 'echo merged run ok; pwd', test_merged: true } } }, env.config);
    const bare = git(repo, 'remote', 'get-url', 'origin').trim();
    const pusher = `${bare}-pusher`;
    execFileSync('git', ['clone', '-q', bare, pusher]);
    await writeFile(join(pusher, 'MOVED.md'), 'moved\n');
    git(pusher, 'add', 'MOVED.md');
    git(pusher, 'commit', '-q', '-m', 'chore: move');
    git(pusher, 'push', '-q', 'origin', 'main');
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    const jobDir = join(env.state, 'jobs', 'app', 'T-1');
    const classic = JSON.parse(await readFile(join(jobDir, 'tests-1.json'), 'utf8'));
    assert.equal(classic.outcome, 'passed');
    assert.equal(classic.merged_into.ref, 'origin/main');
    const [tests] = (await flowResults(env)).filter((result) => result.step === 'tests');
    assert.deepEqual([tests!.status, tests!.iteration, tests!.reason, tests!.reused_from, tests!.omissions, tests!.evidence.length], ['pass', 1, null, null, [], 1]);
    const log = await readFile(join(jobDir, tests!.evidence[0]!.path), 'utf8');
    // pwd printed the merge's worktree: the redaction's own, so not withheld.
    assert.match(log, /^merged run ok\n.*\/worktrees\/app\/\.tests-merge-T-1-[0-9a-f]{12}\n$/u);
    const text = await readFile(join(jobDir, 'mr.md'), 'utf8');
    assert.match(text, /\n### Checks\n- Tests: passed in \d+ s\.\n/u);
    assert.equal(/echo merged run ok|evidence|result-|output\.log/u.test(text), false, text);
  } finally {
    await stop(served);
  }
});

test('through sf serve, a second preparation of the same tree reuses the first run: a pass that names iteration 1, with no log of its own', async () => {
  const { env } = await flowEnv('results-reuse', { test_command: 'echo first run' });
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': MR_TEXT }, text: 'prepared' },
    { write: { 'README.md': 'hello world\n' }, text: 'iteration 2: the same README' }, { write: { '.software-factory/T-1.mr.md': MR_TEXT }, text: 'prepared again' },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    const said = await runCli(env, ['say', 'app', 'T-1', 'Write the README again.']);
    assert.equal(said.code, 0, said.stdout + said.stderr);
    await waitFor(served, 'T-1', 'awaiting_review', 2);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 2);
    const tests = (await flowResults(env)).filter((result) => result.step === 'tests');
    assert.deepEqual(tests.map((result) => [result.iteration, result.status, result.reused_from, result.evidence.length, result.omissions]), [[1, 'pass', null, 1, []], [2, 'pass', 1, 0, []]]);
    const jobDir = join(env.state, 'jobs', 'app', 'T-1');
    assert.equal(await readFile(join(jobDir, tests[0]!.evidence[0]!.path), 'utf8'), 'first run\n');
    // The reuse claimed a folder of its own and keeps nothing in it.
    assert.deepEqual((await readdir(join(jobDir, 'evidence', 'tests'))).sort(), tests.map((result) => result.attempt).sort());
    assert.deepEqual(await readdir(join(jobDir, 'evidence', 'tests', tests[1]!.attempt)), []);
    assert.equal(JSON.parse(await readFile(join(jobDir, 'tests-2.json'), 'utf8')).reused.iteration, 1);
  } finally {
    await stop(served);
  }
});

// --- The command proof and the workflow readers -------------------------------------------------

const TREE = 'a'.repeat(40);
const OTHER = 'c'.repeat(40);
const COMMAND = 'npm test';
const LATER = '2026-12-11T10:20:00.000Z';
const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

// Runs body on a state directory of its own with job app/T-1 on iteration, removed afterwards.
async function withState(body: (state: Awaited<ReturnType<typeof stateWith>>) => Promise<void>, iteration = 1): Promise<void> {
  const state = await stateWith(iteration);
  try {
    await body(state);
  } finally {
    await rm(state.dir, { recursive: true, force: true });
  }
}

// One run's end as the steps write it: the classic record, its result with the proof, then the
// record again with that result attached. Returns the result's attempt id.
async function ended(jobs: JobStore, job: Job, check: Check, classic: TestsRecord, proof?: CommandRun['proof'], output?: string): Promise<string> {
  await jobs.writeTests(job.workspace, job.ticket, job.iteration, classic, check);
  const run: CommandRun = { cwd: '/wt/T-1', ...(output !== undefined ? { output: tailOf(output) } : {}), ...(proof !== undefined ? { proof } : {}) };
  const id = await recordCommandRun(jobs, job, check, run, classic);
  assert.ok(id !== undefined, 'the result was published');
  await attachCommandResult(jobs, job, check, run, classic, id);
  return id;
}

const classicOf = async (jobs: JobStore, job: Job, check: Check = 'tests'): Promise<TestsRecord> => (await jobs.readTests(job.workspace, job.ticket, job.iteration, check))!;

// The classic record written over itself as change makes it (an Accept, a field changed since).
async function rewrite(jobs: JobStore, job: Job, change: (record: TestsRecord) => TestsRecord, check: Check = 'tests'): Promise<void> {
  await jobs.writeTests(job.workspace, job.ticket, job.iteration, change(await classicOf(jobs, job, check)), check);
}

const ref = (step: Check, iteration: number, attempt: string): AttemptRef => ({ step, iteration, attempt });
const noResult = (disposition: CommandCheck['disposition'], reason: string): CommandCheck => ({ result: null, disposition, reason, floorEligible: false });
const PROOF_GAP = noResult('needs_human', 'proof_gap');
const NO_REUSE = noResult('skip', 'no_reusable_pass');
// The evidence check's refusal of a single check (position 0).
const NO_EVIDENCE = { status: 'needs_human', reason: 'no_readable_evidence', missing: [0] };

function withResult(disposition: CommandCheck['disposition'], status: ReviewResult['status'], reason: string | null, attempt: AttemptRef, evidence?: AttemptRef): CommandCheck {
  return {
    result: { stepId: attempt.step, attempt: attempt.attempt, status, findings: [] }, disposition, reason, floorEligible: evidence !== undefined, attempt,
    ...(evidence !== undefined ? { evidenceAttempt: evidence } : {}),
  };
}

const accept = (from: 'failed' | 'unavailable') => (record: TestsRecord): TestsRecord => ({ ...record, outcome: 'accepted_failing', accepted_at: LATER, accepted_from: from });
const MISSING = 'the command was not found (exit 127)';

test('readCommandCheck: no command, no record, a fresh pass with and without its tree, a bypassed pass, a failure, an unavailable run, reasons without a redaction, a reclassified e2e timeout', async () => {
  await withState(async ({ jobs, job }) => {
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, undefined, 'completion'), noResult('unavailable', 'test_command_missing'));
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, undefined, 'bypass'), noResult('unavailable', 'test_command_missing'));
    assert.deepEqual(await readCommandCheck(jobs, job, 'e2e', TREE, undefined, 'bypass'), noResult('skip', 'e2e_unconfigured'));
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', '20261211T101500123Z-00000000'), PROOF_GAP);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'bypass'), NO_REUSE);
    const id = await ended(jobs, job, 'tests', record({ tree: TREE }), { tree: TREE }, 'ok\n');
    const current = ref('tests', 1, id);
    // As written: the proof of the exact command, the classic times and outcome, the tree; the
    // attachment names the result with the same tree.
    const [result] = await testsResults(jobs, job);
    assert.deepEqual(result!.command_proof, { command_sha256: sha(COMMAND), started_at: START, ended_at: END, outcome: 'passed', tree: TREE });
    assert.deepEqual((await classicOf(jobs, job)).workflow_result, { attempt: id, tree: TREE });
    const fresh = withResult('fresh_pass', 'pass', null, current, current);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', id), fresh);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', undefined, COMMAND, 'completion', id), fresh);
    // Bypassed, the same pass is a reuse of its own attempt, only with both trees known.
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'bypass'), withResult('reused_pass', 'pass', null, current, current));
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', undefined, COMMAND, 'bypass'), NO_REUSE);
    // A completion that names no attempt, or another one, proves nothing.
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion'), PROOF_GAP);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', '20261211T101500123Z-00000000'), PROOF_GAP);
  });
  // A pass whose tree was not captured: fresh all the same; bypassed, no reuse.
  await withState(async ({ jobs, job }) => {
    const id = await ended(jobs, job, 'tests', record(), {}, 'ok\n');
    assert.equal(Object.hasOwn((await testsResults(jobs, job))[0]!.command_proof!, 'tree'), false);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', id), withResult('fresh_pass', 'pass', null, ref('tests', 1, id), ref('tests', 1, id)));
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'bypass'), NO_REUSE);
  });
  await withState(async ({ jobs, job }) => {
    const id = await ended(jobs, job, 'tests', record({ outcome: 'failed', exit_code: 1, tree: TREE }), { tree: TREE }, 'not ok 1\n');
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', id), withResult('failed', 'fail', 'exit 1', ref('tests', 1, id)));
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'bypass'), NO_REUSE);
  });
  await withState(async ({ jobs, job }) => {
    const id = await ended(jobs, job, 'tests', record({ outcome: 'unavailable', exit_code: 127, reason: MISSING }));
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', id), withResult('unavailable', 'needs_human', MISSING, ref('tests', 1, id)));
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'bypass'), NO_REUSE);
  });
  // Without a redaction a result keeps no reason: the fixed ones stand in.
  const unredacted: Array<[TestsRecord, CommandCheck['disposition'], ReviewResult['status'], string]> = [
    [record({ outcome: 'failed', exit_code: 1 }), 'failed', 'fail', 'command_failed'],
    [record({ outcome: 'unavailable', exit_code: 127, reason: MISSING }), 'unavailable', 'needs_human', 'command_unavailable'],
  ];
  for (const [classic, disposition, status, reason] of unredacted) {
    await withState(async ({ dir, jobs, job, jobDir }) => {
      await jobs.writeTests('app', 'T-1', 1, classic);
      const proof: CommandProof = { command_sha256: sha(COMMAND), started_at: START, ended_at: END, outcome: classic.outcome as CommandProof['outcome'] };
      const id = await recordCommandResult(site(dir), { step: 'tests', jobDir, iteration: 1, startedAt: START, output: undefined },
        (s, attempt, files) => commandResult('tests', 1, commandOutcome(classic), files, { startedAt: START, endedAt: END }, s, attempt, proof), { redactor: async () => assert.fail('no redaction') });
      assert.ok(id !== undefined);
      await attachCommandResult(jobs, job, 'tests', { cwd: '/wt/T-1' }, classic, id);
      assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', id), withResult(disposition, status, reason, ref('tests', 1, id)));
    });
  }
  // An e2e timeout the port probe reclassified: its result says fail (a timeout) and its proof
  // unavailable; the check is unavailable with the classic reason, and an Accept over it still
  // needs a human.
  const port = '127.0.0.1:9 stopped answering during the run';
  await withState(async ({ jobs, job }) => {
    const e2e = { ...record({ command: 'npm run e2e', outcome: 'unavailable', exit_code: null, timed_out: true, reason: port, tree: TREE }), ports: [9], failed_tests: [] };
    const id = await ended(jobs, job, 'e2e', e2e, { tree: TREE }, 'waiting\n');
    const [result] = (await jobReviewResults(jobs, job)).filter((each) => each.step === 'e2e');
    assert.deepEqual([result!.status, result!.command_proof?.outcome], ['fail', 'unavailable']);
    // The reason is the result's classic reason, as its redaction kept it.
    const kept = result!.classic_reason!;
    assert.match(kept, /:9 stopped answering during the run$/u);
    assert.deepEqual(await readCommandCheck(jobs, job, 'e2e', TREE, 'npm run e2e', 'completion', id), withResult('unavailable', 'needs_human', kept, ref('e2e', 1, id)));
    await rewrite(jobs, job, accept('unavailable'), 'e2e');
    assert.deepEqual(await readCommandCheck(jobs, job, 'e2e', TREE, 'npm run e2e', 'bypass'), withResult('accepted_unavailable', 'needs_human', kept, ref('e2e', 1, id)));
  });
});

test('an Accept over a proved failure passes and cites the failed attempt, its result file as it was; without both trees, with a bad accepted_at or another accepted_from it is a proof gap; over an unavailable run it still needs a human', async () => {
  await withState(async ({ jobs, job, jobDir }) => {
    const id = await ended(jobs, job, 'tests', record({ outcome: 'failed', exit_code: 1, tree: TREE }), { tree: TREE }, 'not ok 1\n');
    const file = resultPath(join(jobDir, 'tests-1.json'), id);
    const before = await readFile(file);
    const attachment = (await classicOf(jobs, job)).workflow_result;
    await rewrite(jobs, job, accept('failed'));
    assert.deepEqual((await classicOf(jobs, job)).workflow_result, attachment);
    const current = ref('tests', 1, id);
    const accepted = withResult('accepted_failure', 'pass', 'accepted_failure', current, current);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'bypass'), accepted);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', id), accepted);
    assert.deepEqual(await readFile(file), before);
    assert.deepEqual(await checkCommandEvidence(jobs, job, [accepted]), { status: 'pass', attempt: current, path: `evidence/tests/${id}/output.log` });
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', undefined, COMMAND, 'bypass'), PROOF_GAP);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', OTHER, COMMAND, 'bypass'), PROOF_GAP);
    // Any valid ISO UTC time is an accepted_at, with or without a fraction.
    for (const at of ['2026-12-11T10:20:00Z', '2026-12-11T10:20:00.5Z', '2026-12-11T10:20:00.123456Z']) {
      await rewrite(jobs, job, (each) => ({ ...accept('failed')(each), accepted_at: at }));
      assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'bypass'), accepted, at);
    }
    const changes: Array<Partial<TestsRecord>> = [
      { accepted_at: 'yesterday' }, { accepted_at: '2026-12-11T24:00:00Z' }, { accepted_at: '2026-12-11T10:20:00+00:00' }, { accepted_at: undefined }, { accepted_from: 'unavailable' }, { accepted_from: undefined },
    ];
    for (const change of changes) {
      await rewrite(jobs, job, (each) => ({ ...accept('failed')(each), ...change }));
      assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'bypass'), PROOF_GAP, JSON.stringify(change));
    }
  });
  await withState(async ({ jobs, job }) => {
    await ended(jobs, job, 'tests', record({ outcome: 'failed', exit_code: 1 }), {}, 'not ok 1\n');
    await rewrite(jobs, job, accept('failed'));
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'bypass'), PROOF_GAP);
  });
  await withState(async ({ jobs, job }) => {
    const id = await ended(jobs, job, 'tests', record({ outcome: 'unavailable', exit_code: 127, reason: MISSING, tree: TREE }), { tree: TREE });
    await rewrite(jobs, job, accept('unavailable'));
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'bypass'), withResult('accepted_unavailable', 'needs_human', MISSING, ref('tests', 1, id)));
  });
});

// A reuse of iteration 1's run (started at START) on TREE, its own times LATER.
const reuseOf = (iteration: number): TestsRecord => record({ started_at: LATER, ended_at: LATER, duration_ms: 0, tree: TREE, reused: { iteration, started_at: START, duration_ms: 90_500 } });

test('a reuse proves its original pass through that pass\'s own result: on another iteration, and on the same one after its classic record was overwritten; a hit that does not prove it binds no source', async () => {
  await withState(async ({ jobs, job }) => {
    const first = { ...job, iteration: 1 };
    const original = await ended(jobs, first, 'tests', record({ tree: TREE }), { tree: TREE }, 'first\n');
    const hit = { iteration: 1, record: await classicOf(jobs, first) };
    const source = await reusedSource(jobs, job, 'tests', hit, TREE, COMMAND);
    assert.deepEqual(source, { iteration: 1, attempt: original });
    const { workflow_result: _attachment, ...legacy } = hit.record;
    const unproved: Array<[typeof hit, string | undefined, string]> = [
      [hit, undefined, COMMAND], [hit, OTHER, COMMAND], [hit, TREE, 'npm  test'], [{ ...hit, record: { ...hit.record, command: 'npm  test' } }, TREE, 'npm  test'],
      [{ ...hit, record: { ...hit.record, started_at: LATER } }, TREE, COMMAND], [{ iteration: 2, record: hit.record }, TREE, COMMAND], [{ ...hit, record: legacy }, TREE, COMMAND],
      [{ ...hit, record: { ...hit.record, workflow_result: { attempt: original, tree: OTHER } } }, TREE, COMMAND],
      // The selected record must agree with its own result: an attachment without the tree its
      // result proves, or with a source its result does not hold; other times; an Accept.
      [{ ...hit, record: { ...hit.record, workflow_result: { attempt: original } } }, TREE, COMMAND],
      [{ ...hit, record: { ...hit.record, workflow_result: { attempt: original, tree: TREE, source: { iteration: 1, attempt: original } } } }, TREE, COMMAND],
      [{ ...hit, record: { ...hit.record, ended_at: LATER } }, TREE, COMMAND],
      [{ ...hit, record: accept('failed')(hit.record) }, TREE, COMMAND],
    ];
    for (const [each, tree, command] of unproved) {
      assert.equal(await reusedSource(jobs, job, 'tests', each, tree, command), undefined, JSON.stringify([each.iteration, tree, command]));
    }
    const reuse = await ended(jobs, job, 'tests', reuseOf(1), { tree: TREE, source: source! });
    assert.deepEqual((await classicOf(jobs, job)).workflow_result, { attempt: reuse, tree: TREE, source: { iteration: 1, attempt: original } });
    const check = withResult('reused_pass', 'pass', null, ref('tests', 2, reuse), ref('tests', 1, original));
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', reuse), check);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'bypass'), check);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', undefined, COMMAND, 'completion', reuse), PROOF_GAP);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', undefined, COMMAND, 'bypass'), NO_REUSE);
    // It cites the original pass's log; a hit that is itself the reuse binds the same source.
    assert.deepEqual(await checkCommandEvidence(jobs, job, [check]), { status: 'pass', attempt: ref('tests', 1, original), path: `evidence/tests/${original}/output.log` });
    // A selected reuse is proved against its own result too: its attachment must hold the tree and
    // the source that result holds.
    const reuseHit = { iteration: 2, record: await classicOf(jobs, job) };
    for (const workflow_result of [{ attempt: reuse, source: { iteration: 1, attempt: original } }, { attempt: reuse, tree: TREE }, { attempt: reuse, tree: TREE, source: { iteration: 1, attempt: reuse } }]) {
      assert.equal(await reusedSource(jobs, job, 'tests', { ...reuseHit, record: { ...reuseHit.record, workflow_result } }, TREE, COMMAND), undefined, JSON.stringify(workflow_result));
    }
    assert.deepEqual(await reusedSource(jobs, job, 'tests', { iteration: 2, record: await classicOf(jobs, job) }, TREE, COMMAND), { iteration: 1, attempt: original });
  }, 2);
  // A reuse whose source was not proved: no reuse, and no source for the next one either.
  await withState(async ({ jobs, job }) => {
    await ended(jobs, { ...job, iteration: 1 }, 'tests', record({ tree: TREE }), { tree: TREE }, 'first\n');
    const reuse = await ended(jobs, job, 'tests', reuseOf(1), { tree: TREE });
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', reuse), PROOF_GAP);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'bypass'), NO_REUSE);
    assert.equal(await reusedSource(jobs, job, 'tests', { iteration: 2, record: await classicOf(jobs, job) }, TREE, COMMAND), undefined);
  }, 2);
  // On the same iteration the reuse overwrites the original's classic record; its result still proves it.
  await withState(async ({ jobs, job }) => {
    const original = await ended(jobs, job, 'tests', record({ tree: TREE }), { tree: TREE }, 'first\n');
    const source = await reusedSource(jobs, job, 'tests', { iteration: 1, record: await classicOf(jobs, job) }, TREE, COMMAND);
    const reuse = await ended(jobs, job, 'tests', reuseOf(1), { tree: TREE, source: source! });
    assert.equal((await classicOf(jobs, job)).reused?.iteration, 1);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', reuse), withResult('reused_pass', 'pass', null, ref('tests', 1, reuse), ref('tests', 1, original)));
  });
});

test('reuse metadata that is null or malformed proves nothing and throws nothing: a selected record with it binds no source, and its check is a proof gap', async () => {
  const malformed: unknown[] = [null, {}, 'reused', [], { iteration: '1', started_at: START, duration_ms: 1 }, { iteration: 0, started_at: START, duration_ms: 1 }, { iteration: 1, started_at: null, duration_ms: 1 }, { iteration: 1, started_at: START }];
  for (const reused of malformed) {
    await withState(async ({ jobs, job }) => {
      const id = await ended(jobs, job, 'tests', record({ tree: TREE }), { tree: TREE }, 'ok\n');
      await rewrite(jobs, job, (each) => ({ ...each, reused: reused as TestsRecord['reused'] }));
      const hit = { iteration: 1, record: await classicOf(jobs, job) };
      assert.equal(await reusedSource(jobs, job, 'tests', hit, TREE, COMMAND), undefined, JSON.stringify(reused));
      assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', id), PROOF_GAP, JSON.stringify(reused));
      assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'bypass'), NO_REUSE, JSON.stringify(reused));
    });
  }
});

test('readCommandAttempt reads the one attempt asked for: a retry of one iteration keeps both, each by its id; another step, an iteration out of range, a malformed id or a linked file is none; a completion holds only the latest attachment', async () => {
  await withState(async ({ jobs, job, jobDir }) => {
    const first = await ended(jobs, job, 'tests', record({ outcome: 'failed', exit_code: 1 }), {}, 'not ok\n');
    const retry = await ended(jobs, job, 'tests', record({ started_at: LATER, ended_at: LATER }), {}, 'ok\n');
    assert.deepEqual([(await readCommandAttempt(jobs, job, 'tests', 1, first))?.status, (await readCommandAttempt(jobs, job, 'tests', 1, retry))?.command_proof?.started_at], ['fail', LATER]);
    const asked: Array<['tests' | 'e2e', number, string]> = [
      ['e2e', 1, first], ['tests', 2, first], ['tests', 0, first], ['tests', -1, first], ['tests', 1.5, first], ['tests', Number.MAX_SAFE_INTEGER + 1, first], ['tests', 1, 'x'], ['tests', 1, `${first.slice(0, -1)}G`],
    ];
    for (const [step, iteration, attempt] of asked) {
      assert.equal(await readCommandAttempt(jobs, job, step, iteration, attempt), undefined, `${step} ${iteration} ${attempt}`);
    }
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', undefined, COMMAND, 'completion', first), PROOF_GAP);
    assert.equal((await readCommandCheck(jobs, job, 'tests', undefined, COMMAND, 'completion', retry)).disposition, 'fresh_pass');
    const file = resultPath(join(jobDir, 'tests-1.json'), retry);
    await rename(file, `${file}.moved`);
    await symlink(`${file}.moved`, file);
    assert.equal(await readCommandAttempt(jobs, job, 'tests', 1, retry), undefined);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', undefined, COMMAND, 'completion', retry), PROOF_GAP);
  });
});

test('a command proof reads back whole or the result does not: absent stays absent, any malformed field rejects a tests or e2e result, another step leaves it out; a proof that would not read back is never written', () => {
  const attempt = '20261211T101500123Z-89abcdef';
  const proof: CommandProof = { command_sha256: sha(COMMAND), started_at: START, ended_at: END, outcome: 'passed', tree: TREE, source: { iteration: 1, attempt: '20261211T101500123Z-0123abcd' } };
  const made = (step: 'tests' | 'e2e' | 'merge_check', given?: CommandProof): ReviewResult => commandResult(step, 1, outcome('pass', null), { evidence: [], omissions: [] }, { startedAt: START, endedAt: END }, scrub, attempt, given);
  const raw = (step: 'tests' | 'e2e' | 'merge_check', value: unknown): Record<string, unknown> => ({ ...made(step), command_proof: value });
  const { tree: _tree, source: _source, ...bare } = proof;
  const bad: unknown[] = [
    null, 'proof', [], { ...proof, command_sha256: sha(COMMAND).toUpperCase() }, { ...proof, command_sha256: sha(COMMAND).slice(1) }, { ...proof, command_sha256: undefined },
    { ...proof, started_at: END, ended_at: START }, { ...proof, started_at: '2026-12-11T10:15:00.123+01:00' }, { ...proof, ended_at: '2026-12-11T10:16:30.Z' },
    { ...proof, ended_at: '2026-12-11 10:16:30Z' }, { ...proof, ended_at: '2026-12-11T10:16:30z' }, { ...proof, ended_at: '2026-12-11T24:00:00Z' }, { ...proof, ended_at: '2026-12-11T10:16Z' },
    // In order to the last digit of a fraction: within one millisecond too.
    { ...proof, started_at: '2026-12-11T10:15:00.51Z', ended_at: '2026-12-11T10:15:00.5Z' }, { ...proof, started_at: '2026-12-11T10:15:00.1236Z', ended_at: '2026-12-11T10:15:00.1235Z' },
    { ...proof, started_at: '2026-02-30T10:15:00.123Z' }, { ...proof, ended_at: undefined }, { ...proof, outcome: 'accepted_failing' }, { ...proof, outcome: undefined },
    { ...proof, tree: 'A'.repeat(40) }, { ...proof, tree: 'a'.repeat(39) }, { ...proof, tree: 'a'.repeat(41) }, { ...proof, tree: 'a'.repeat(63) }, { ...proof, tree: null },
    { ...proof, source: { iteration: 0, attempt } }, { ...proof, source: { iteration: 1.5, attempt } }, { ...proof, source: { iteration: Number.MAX_SAFE_INTEGER + 1, attempt } },
    { ...proof, source: { iteration: '1', attempt } }, { ...proof, source: { iteration: 1, attempt: 'x' } }, { ...proof, source: null },
  ];
  for (const step of ['tests', 'e2e'] as const) {
    assert.equal(Object.hasOwn(parseResult(made(step))!, 'command_proof'), false);
    assert.deepEqual(parseResult(raw(step, proof))!.command_proof, proof);
    assert.deepEqual(parseResult(raw(step, bare))!.command_proof, bare);
    assert.deepEqual(parseResult(raw(step, { ...proof, tree: 'd'.repeat(64), ended_at: START }))!.command_proof, { ...proof, tree: 'd'.repeat(64), ended_at: START });
    // Every valid ISO UTC time: a fraction of any length or none, kept as written, in order.
    const times: Array<[string, string]> = [
      ['2026-12-11T10:15:00Z', '2026-12-11T10:16:30Z'], ['2026-12-11T10:15:00.123456Z', '2026-12-11T10:15:00.1235Z'], ['2026-12-11T10:15:00.5Z', '2026-12-11T10:15:00.50Z'],
      ['2026-12-11T10:15:00Z', '2026-12-11T10:15:00.000Z'], ['2024-02-29T23:59:59.9Z', '2024-03-01T00:00:00Z'],
    ];
    for (const [started_at, ended_at] of times) {
      assert.deepEqual(parseResult(raw(step, { ...proof, started_at, ended_at }))?.command_proof, { ...proof, started_at, ended_at }, `${started_at} ${ended_at}`);
    }
    for (const value of bad) {
      assert.equal(parseResult(raw(step, value)), undefined, `${step}: ${JSON.stringify(value)}`);
    }
  }
  assert.equal(Object.hasOwn(parseResult(raw('merge_check', proof))!, 'command_proof'), false);
  assert.equal(Object.hasOwn(parseResult(raw('merge_check', 'proof'))!, 'command_proof'), false);
  assert.deepEqual(made('tests', proof).command_proof, proof);
  assert.equal(Object.hasOwn(made('tests', { ...proof, started_at: END, ended_at: START }), 'command_proof'), false);
  assert.equal(Object.hasOwn(made('merge_check', proof), 'command_proof'), false);
});

test('a proof that disagrees with its record proves nothing: another tree in the attachment, the record or the ask; another source; another command; other times; another outcome; a reuse it does not prove; a legacy record or result; a result gone', async () => {
  const changes: Array<[string, (record: TestsRecord) => TestsRecord]> = [
    ['attachment tree', (each) => ({ ...each, workflow_result: { ...each.workflow_result!, tree: OTHER } })],
    ['attachment without tree', (each) => ({ ...each, workflow_result: { attempt: each.workflow_result!.attempt } })],
    ['attachment source', (each) => ({ ...each, workflow_result: { ...each.workflow_result!, source: { iteration: 1, attempt: each.workflow_result!.attempt } } })],
    ['attachment attempt', (each) => ({ ...each, workflow_result: { ...each.workflow_result!, attempt: 'x' } })],
    ['record tree', (each) => ({ ...each, tree: OTHER })],
    ['record command', (each) => ({ ...each, command: 'npm  test' })],
    ['started_at', (each) => ({ ...each, started_at: LATER })],
    ['ended_at', (each) => ({ ...each, ended_at: LATER })],
    ['outcome', (each) => ({ ...each, outcome: 'failed', exit_code: 1 })],
    ['reuse', (each) => ({ ...each, reused: { iteration: 1, started_at: START, duration_ms: 1 } })],
    ['legacy record', ({ workflow_result: _attachment, ...each }) => each],
  ];
  for (const [what, change] of changes) {
    await withState(async ({ jobs, job }) => {
      const id = await ended(jobs, job, 'tests', record({ tree: TREE }), { tree: TREE }, 'ok\n');
      await rewrite(jobs, job, change);
      assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', id), PROOF_GAP, what);
      assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'bypass'), NO_REUSE, what);
    });
  }
  await withState(async ({ jobs, job, jobDir }) => {
    const id = await ended(jobs, job, 'tests', record({ tree: TREE }), { tree: TREE }, 'ok\n');
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', OTHER, COMMAND, 'completion', id), PROOF_GAP);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, 'npm  test', 'completion', id), PROOF_GAP);
    await rm(resultPath(join(jobDir, 'tests-1.json'), id));
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', id), PROOF_GAP);
  });
  // A result written before command proofs, attached all the same.
  await withState(async ({ dir, jobs, job, jobDir }) => {
    const classic = record({ tree: TREE });
    await jobs.writeTests('app', 'T-1', 1, classic);
    assert.deepEqual(await recordTests(dir, jobDir, classic, 'ok\n'), []);
    const [legacy] = await testsResults(jobs, job);
    assert.equal(Object.hasOwn(legacy!, 'command_proof'), false);
    await attachCommandResult(jobs, job, 'tests', { cwd: '/wt/T-1', proof: { tree: TREE } }, classic, legacy!.attempt);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', legacy!.attempt), PROOF_GAP);
    assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'bypass'), NO_REUSE);
  });
});

test('recordCommandRun keeps a fresh failed e2e run\'s failed spec names on its result, redacted and without blank ones; a pass, a reuse and a tests run keep none', async () => {
  await withState(async ({ jobs, job }) => {
    const e2e = (extra: Partial<TestsRecord>, failed: string[]) => ({ ...record({ command: 'npx cypress run', ...extra }), ports: [], failed_tests: failed });
    const names = ['cypress/e2e/forms.cy.ts', '  ', '../up/x.cy.ts'];
    const failedId = await ended(jobs, job, 'e2e', e2e({ outcome: 'failed', exit_code: 1 }, names), { tree: TREE }, 'failing\n');
    const passedId = await ended(jobs, job, 'e2e', e2e({ started_at: LATER, ended_at: LATER }, names), { tree: TREE }, 'ok\n');
    const reusedId = await ended(jobs, job, 'e2e', e2e({ outcome: 'failed', exit_code: 1, reused: { iteration: 1 } } as Partial<TestsRecord>, names), { tree: TREE });
    const testsId = await ended(jobs, job, 'tests', { ...record({ outcome: 'failed', exit_code: 1 }), failed_tests: names } as TestsRecord, { tree: TREE }, 'failing\n');
    const results = new Map((await jobReviewResults(jobs, job)).map((result) => [`${result.step} ${result.attempt}`, result]));
    assert.deepEqual(results.get(`e2e ${failedId}`)?.failed_tests, ['cypress/e2e/forms.cy.ts', '[path withheld]']);
    for (const key of [`e2e ${passedId}`, `e2e ${reusedId}`, `tests ${testsId}`]) {
      const result = results.get(key);
      assert.ok(result !== undefined, key);
      assert.equal('failed_tests' in result, false, key);
    }
  });
});

test('a result that cannot be published gives no id and nothing is attached; an attachment that cannot be written logs its own gap line, the classic record and the result as they were', async () => {
  const lines: string[] = [];
  const logged = console.error;
  console.error = (line: unknown) => void lines.push(String(line));
  try {
    await withState(async ({ jobs, job, jobDir }) => {
      const elsewhere = await mkdtemp(join(tmpdir(), 'sf-test-results-elsewhere-'));
      try {
        await symlink(elsewhere, join(jobDir, 'evidence'));
        const classic = record({ tree: TREE });
        await jobs.writeTests('app', 'T-1', 1, classic);
        assert.equal(await recordCommandRun(jobs, job, 'tests', { cwd: '/wt/T-1', output: tailOf('ok\n'), proof: { tree: TREE } }, classic), undefined);
        assert.deepEqual(lines, [resultGapLine(job, 'tests')]);
        assert.deepEqual(await testsResults(jobs, job), []);
        assert.equal(Object.hasOwn(await classicOf(jobs, job), 'workflow_result'), false);
        assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion'), PROOF_GAP);
      } finally {
        await rm(elsewhere, { recursive: true, force: true });
      }
    });
    lines.length = 0;
    await withState(async ({ jobs, job }) => {
      const classic = record({ tree: TREE });
      await jobs.writeTests('app', 'T-1', 1, classic);
      const run: CommandRun = { cwd: '/wt/T-1', output: tailOf('ok\n'), proof: { tree: TREE } };
      const id = await recordCommandRun(jobs, job, 'tests', run, classic);
      assert.ok(id !== undefined);
      await attachCommandResult({ writeTests: async () => assert.fail('disk full') }, job, 'tests', run, classic, id);
      assert.deepEqual(lines, [attachmentGapLine(job, 'tests')]);
      assert.deepEqual(await classicOf(jobs, job), classic);
      assert.deepEqual((await testsResults(jobs, job)).map((each) => [each.attempt, each.command_proof?.tree]), [[id, TREE]]);
      assert.deepEqual(await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', id), PROOF_GAP);
    });
  } finally {
    console.error = logged;
  }
});

test('the evidence check proves a check again before it cites it: a reuse whose original result changed since (tree, start, command, outcome, a source of its own), whose own record changed, or an Accept now over an unavailable run cites nothing', async () => {
  // The original pass's result rewritten in place as change makes it (the file is replaced whole).
  const tamper = async (jobDir: string, iteration: number, attempt: string, change: (result: Record<string, any>) => void): Promise<void> => {
    const file = resultPath(join(jobDir, `tests-${iteration}.json`), attempt);
    const result = JSON.parse(await readFile(file, 'utf8'));
    change(result);
    await rm(file);
    await writeFile(file, JSON.stringify(result));
  };
  const changes: Array<[string, (result: Record<string, any>) => void]> = [
    ['tree', (result) => void (result.command_proof.tree = OTHER)],
    ['start', (result) => void (result.command_proof.started_at = LATER)],
    ['command', (result) => void (result.command_proof.command_sha256 = sha('npm  test'))],
    ['outcome', (result) => void (result.command_proof.outcome = 'failed')],
    ['status', (result) => void (result.status = 'fail')],
    ['source', (result) => void (result.command_proof.source = { iteration: 1, attempt: result.attempt })],
    ['no proof', (result) => void delete result.command_proof],
  ];
  for (const [what, change] of changes) {
    await withState(async ({ jobs, job, jobDir }) => {
      const original = await ended(jobs, { ...job, iteration: 1 }, 'tests', record({ tree: TREE }), { tree: TREE }, 'first\n');
      const source = await reusedSource(jobs, job, 'tests', { iteration: 1, record: await classicOf(jobs, { ...job, iteration: 1 }) }, TREE, COMMAND);
      const reuse = await ended(jobs, job, 'tests', reuseOf(1), { tree: TREE, source: source! });
      const check = await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', reuse);
      assert.equal(check.disposition, 'reused_pass');
      assert.equal((await checkCommandEvidence(jobs, job, [check])).status, 'pass');
      await tamper(jobDir, 1, original, change);
      assert.deepEqual(await checkCommandEvidence(jobs, job, [check]), NO_EVIDENCE, what);
    }, 2);
  }
  // The reuse's own record changed since: its command, its reuse.
  for (const change of [(each: TestsRecord) => ({ ...each, command: 'npm  test' }), (each: TestsRecord) => ({ ...each, reused: { iteration: 1, started_at: LATER, duration_ms: 1 } })]) {
    await withState(async ({ jobs, job }) => {
      await ended(jobs, { ...job, iteration: 1 }, 'tests', record({ tree: TREE }), { tree: TREE }, 'first\n');
      const source = await reusedSource(jobs, job, 'tests', { iteration: 1, record: await classicOf(jobs, { ...job, iteration: 1 }) }, TREE, COMMAND);
      const reuse = await ended(jobs, job, 'tests', reuseOf(1), { tree: TREE, source: source! });
      const check = await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', reuse);
      await rewrite(jobs, job, change);
      assert.deepEqual(await checkCommandEvidence(jobs, job, [check]), NO_EVIDENCE);
    }, 2);
  }
  // An accepted failure whose Accept now names an unavailable run.
  await withState(async ({ jobs, job }) => {
    await ended(jobs, job, 'tests', record({ outcome: 'failed', exit_code: 1, tree: TREE }), { tree: TREE }, 'not ok\n');
    await rewrite(jobs, job, accept('failed'));
    const check = await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'bypass');
    assert.equal((await checkCommandEvidence(jobs, job, [check])).status, 'pass');
    await rewrite(jobs, job, (each) => ({ ...each, accepted_from: 'unavailable' }));
    assert.deepEqual(await checkCommandEvidence(jobs, job, [check]), NO_EVIDENCE);
  });
});

test('the evidence check needs a readable file of every floor-eligible check, never only the first one\'s: the pass names the first check\'s, a linked or missing file of any check refuses it with that check\'s position, a quiet pass has none, a failure is not eligible, a check whose attachment changed since is not bound', async () => {
  const e2eRecord = { ...record({ command: 'npm run e2e', tree: TREE }), ports: [], failed_tests: [] };
  await withState(async ({ jobs, job, jobDir }) => {
    const tests = await ended(jobs, job, 'tests', record({ tree: TREE }), { tree: TREE }, 'tests ok\n');
    const e2e = await ended(jobs, job, 'e2e', e2eRecord, { tree: TREE }, 'e2e ok\n');
    const checks = [await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', tests), await readCommandCheck(jobs, job, 'e2e', TREE, 'npm run e2e', 'completion', e2e)];
    assert.deepEqual(checks.map((check) => check.disposition), ['fresh_pass', 'fresh_pass']);
    const [testsLog, e2eLog] = [`evidence/tests/${tests}/output.log`, `evidence/e2e/${e2e}/output.log`];
    assert.deepEqual(await checkCommandEvidence(jobs, job, checks), { status: 'pass', attempt: ref('tests', 1, tests), path: testsLog });
    assert.deepEqual(await checkCommandEvidence(jobs, job, [...checks].reverse()), { status: 'pass', attempt: ref('e2e', 1, e2e), path: e2eLog });
    await rename(join(jobDir, testsLog), join(jobDir, 'moved.log'));
    await symlink(join(jobDir, 'moved.log'), join(jobDir, testsLog));
    assert.deepEqual(await checkCommandEvidence(jobs, job, checks), { status: 'needs_human', reason: 'no_readable_evidence', missing: [0] });
    await rm(join(jobDir, testsLog));
    await rm(join(jobDir, e2eLog));
    assert.deepEqual(await checkCommandEvidence(jobs, job, checks), { status: 'needs_human', reason: 'no_readable_evidence', missing: [0, 1] });
    assert.deepEqual(await checkCommandEvidence(jobs, job, []), { status: 'needs_human', reason: 'no_readable_evidence', missing: [] });
  });
  // The gate's case: a passing test command that printed nothing (its empty log counts for the tests)
  // and an e2e check whose log is missing, linked or empty: refused with the e2e's position; with the
  // e2e's log readable, a pass.
  await withState(async ({ jobs, job, jobDir }) => {
    const tests = await ended(jobs, job, 'tests', record({ tree: TREE }), { tree: TREE }, '');
    const e2e = await ended(jobs, job, 'e2e', e2eRecord, { tree: TREE }, 'e2e ok\n');
    const checks = [await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', tests), await readCommandCheck(jobs, job, 'e2e', TREE, 'npm run e2e', 'completion', e2e)];
    const [testsLog, e2eLog] = [`evidence/tests/${tests}/output.log`, `evidence/e2e/${e2e}/output.log`];
    assert.equal(await readFile(join(jobDir, testsLog), 'utf8'), '');
    assert.deepEqual(await checkCommandEvidence(jobs, job, checks), { status: 'pass', attempt: ref('tests', 1, tests), path: testsLog });
    const e2eGap = { status: 'needs_human', reason: 'no_readable_evidence', missing: [1] };
    await rename(join(jobDir, e2eLog), join(jobDir, 'e2e-moved.log'));
    assert.deepEqual(await checkCommandEvidence(jobs, job, checks), e2eGap, 'missing');
    await symlink(join(jobDir, 'e2e-moved.log'), join(jobDir, e2eLog));
    assert.deepEqual(await checkCommandEvidence(jobs, job, checks), e2eGap, 'linked');
    await rm(join(jobDir, e2eLog));
    await writeFile(join(jobDir, e2eLog), '');
    assert.deepEqual(await checkCommandEvidence(jobs, job, checks), e2eGap, 'an empty e2e log never stands in');
  });
  // An e2e pass that kept no evidence at all (no output, so no log) beside the silent tests: refused too.
  await withState(async ({ jobs, job }) => {
    const tests = await ended(jobs, job, 'tests', record({ tree: TREE }), { tree: TREE }, '');
    const e2e = await ended(jobs, job, 'e2e', e2eRecord, { tree: TREE });
    const checks = [await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', tests), await readCommandCheck(jobs, job, 'e2e', TREE, 'npm run e2e', 'completion', e2e)];
    assert.deepEqual(checks.map((check) => check.floorEligible), [true, true]);
    assert.deepEqual(await checkCommandEvidence(jobs, job, checks), { status: 'needs_human', reason: 'no_readable_evidence', missing: [1] });
  });
  await withState(async ({ jobs, job }) => {
    const quiet = await ended(jobs, job, 'tests', record({ tree: TREE }), { tree: TREE });
    const check = await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', quiet);
    assert.deepEqual([check.disposition, check.floorEligible], ['fresh_pass', true]);
    assert.deepEqual(await checkCommandEvidence(jobs, job, [check]), NO_EVIDENCE);
  });
  await withState(async ({ jobs, job }) => {
    const failed = await ended(jobs, job, 'tests', record({ outcome: 'failed', exit_code: 1, tree: TREE }), { tree: TREE }, 'not ok\n');
    const check = await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', failed);
    assert.deepEqual([check.disposition, check.floorEligible], ['failed', false]);
    assert.deepEqual(await checkCommandEvidence(jobs, job, [check]), NO_EVIDENCE);
    // Marked eligible, a check that cites another step's attempt is not bound.
    assert.deepEqual(await checkCommandEvidence(jobs, job, [{ ...check, floorEligible: true, evidenceAttempt: ref('e2e', 1, failed) }]), NO_EVIDENCE);
  });
  await withState(async ({ jobs, job }) => {
    const first = await ended(jobs, job, 'tests', record({ tree: TREE }), { tree: TREE }, 'ok\n');
    const check = await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', first);
    await ended(jobs, job, 'tests', record({ started_at: LATER, ended_at: LATER, tree: TREE }), { tree: TREE }, 'again\n');
    assert.deepEqual(await checkCommandEvidence(jobs, job, [check]), NO_EVIDENCE);
  });
  // A result that lists two logs: the first readable one, in its order.
  await withState(async ({ jobs, job, jobDir }) => {
    const classic = record({ tree: TREE });
    await jobs.writeTests('app', 'T-1', 1, classic);
    const id = '20261211T101500123Z-0123abcd';
    const folder = join(jobDir, 'evidence', 'tests', id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'second.log'), 'second\n');
    const entry = (name: string) => ({ kind: 'log' as const, path: `evidence/tests/${id}/${name}`, note: name, producer: 'tests', created_at: END });
    const proof: CommandProof = { command_sha256: sha(COMMAND), started_at: START, ended_at: END, outcome: 'passed', tree: TREE };
    await writeResultAt(join(jobDir, 'tests-1.json'), commandResult('tests', 1, commandOutcome(classic), { evidence: [entry('first.log'), entry('second.log')], omissions: [] }, { startedAt: START, endedAt: END }, scrub, id, proof));
    await attachCommandResult(jobs, job, 'tests', { cwd: '/wt/T-1', proof: { tree: TREE } }, classic, id);
    const check = await readCommandCheck(jobs, job, 'tests', TREE, COMMAND, 'completion', id);
    assert.deepEqual(await checkCommandEvidence(jobs, job, [check]), { status: 'pass', attempt: ref('tests', 1, id), path: `evidence/tests/${id}/second.log` });
    await writeFile(join(folder, 'first.log'), 'first\n');
    assert.deepEqual(await checkCommandEvidence(jobs, job, [check]), { status: 'pass', attempt: ref('tests', 1, id), path: `evidence/tests/${id}/first.log` });
  });
});

// The quality floor on a run on the merge (SF-449): the job's pinned target and base, the merge's tree.
const [TARGET, BASE, MERGED] = ['d'.repeat(40), 'e'.repeat(40), 'f'.repeat(40)];
const onMerge = (commit = TARGET, base = BASE): NonNullable<TestsRecord['merged_into']> => ({ ref: 'origin/main', commit, base });
const TESTS_FLOOR = [{ id: 'tests', check: 'tests' as const }];

// The iteration's meta.json with its commit_tree, as publish writes it.
async function putMeta(jobs: JobStore, iteration: number, tree: string): Promise<void> {
  await jobs.writeIteration('app', 'T-1', {
    report: 'r', patch: Buffer.from(''),
    meta: { iteration, started_at: START, ended_at: END, denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: null, cost_usd_total: null, duration_ms: null, commit_tree: tree, base_commit: BASE },
  });
}

test('the quality floor of a job whose base moved since its iteration (a part rebased onto a newer commit) credits a pass on the worktree on the tree its own result proves, and only then', async () => {
  const floor = (jobs: JobStore, job: Job) => readFloor(jobs, job, TESTS_FLOOR, { testCommand: COMMAND });
  const unmet = (reason: string) => ({ met: false, unmet: [`tests: ${reason}`], noEvidence: [], stale: [] });
  await withState(async ({ jobs, job: bare }) => {
    const [job, moved] = [BASE, OTHER].map((base) => ({ ...bare, target_commit: TARGET, base_commit: base })) as [Job, Job];
    await putMeta(jobs, 1, TREE);
    // The worktree's tree is not the iteration's: the record names none, its proof does.
    await ended(jobs, moved, 'tests', record({}), { tree: MERGED }, 'ok\n');
    assert.deepEqual(await floor(jobs, moved), { met: true });
    assert.deepEqual(await floor(jobs, job), unmet('no_reusable_pass'), 'the base the iteration was made on: its tree alone');
    // A failure is none until the user accepts it.
    await ended(jobs, moved, 'tests', record({ outcome: 'failed', exit_code: 1 }), { tree: MERGED }, 'not ok\n');
    assert.deepEqual(await floor(jobs, moved), unmet('no_reusable_pass'));
    // An Accept counts only on the iteration's tree, wherever the failure ran.
    await rewrite(jobs, moved, accept('failed'));
    assert.deepEqual(await floor(jobs, moved), unmet('proof_gap'), 'over a failure of the moved worktree');
    await rewrite(jobs, moved, (each) => ({ ...each, merged_into: onMerge() }));
    assert.deepEqual(await floor(jobs, moved), unmet('proof_gap'), 'over a failure on a merge');
  });
  // The Accept given before the base moved, over a failure of the iteration's own tree, stays.
  await withState(async ({ jobs, job: bare }) => {
    const [job, moved] = [BASE, OTHER].map((base) => ({ ...bare, target_commit: TARGET, base_commit: base })) as [Job, Job];
    await putMeta(jobs, 1, TREE);
    await ended(jobs, job, 'tests', record({ outcome: 'failed', exit_code: 1 }), { tree: TREE }, 'not ok\n');
    await rewrite(jobs, job, accept('failed'));
    assert.deepEqual([await floor(jobs, job), await floor(jobs, moved)], [{ met: true }, { met: true }]);
  });
  // Without a proved tree nothing is credited.
  await withState(async ({ jobs, job: bare }) => {
    await putMeta(jobs, 1, TREE);
    await ended(jobs, bare, 'tests', record({}), {}, 'ok\n');
    assert.deepEqual(await floor(jobs, { ...bare, target_commit: TARGET, base_commit: OTHER }), unmet('no_reusable_pass'));
  });
});

test('the quality floor credits a pass on the merge into the job\'s pinned target from its base, fresh or reused, on the merge\'s tree; another target, base, command or proof tree, no evidence, or an Accept on the merge does not meet it', async () => {
  const floor = (jobs: JobStore, job: Job, command = COMMAND) => readFloor(jobs, job, TESTS_FLOOR, { testCommand: command });
  const unmet = (reason: string, stale: boolean) => ({ met: false, unmet: [`tests: ${reason}`], noEvidence: [], stale: stale ? TESTS_FLOOR : [] });
  await withState(async ({ jobs, job: bare }) => {
    const job = { ...bare, target_commit: TARGET, base_commit: BASE };
    await putMeta(jobs, 1, TREE);
    await ended(jobs, job, 'tests', record({ tree: MERGED, merged_into: onMerge() }), { tree: MERGED }, 'ok\n');
    assert.deepEqual(await floor(jobs, job), { met: true }, 'a fresh pass on the current merge');
    // Another target commit or base: stale, the pass proves nothing (floor Retry may run it on the worktree).
    assert.deepEqual(await floor(jobs, { ...job, target_commit: OTHER }), unmet('no_reusable_pass', true), 'a newer target');
    assert.deepEqual(await floor(jobs, { ...job, base_commit: OTHER }), unmet('no_reusable_pass', true), 'another base');
    assert.deepEqual(await floor(jobs, { ...job, target_commit: null }), unmet('no_reusable_pass', true), 'no pinned target');
    assert.deepEqual(await floor(jobs, job, 'npm  test'), unmet('no_reusable_pass', false), 'another command');
    // Stale even when the merge's tree is the iteration's own.
    await putMeta(jobs, 1, MERGED);
    assert.deepEqual(await floor(jobs, { ...job, target_commit: OTHER }), unmet('no_reusable_pass', true), 'same tree, older target');
    assert.deepEqual(await floor(jobs, job), { met: true });
  });
  // A pass on the current merge whose attachment was never written: unproved, but its Retry on the worktree stays open (stale).
  await withState(async ({ jobs, job: bare }) => {
    const job = { ...bare, target_commit: TARGET, base_commit: BASE };
    await putMeta(jobs, 1, TREE);
    await ended(jobs, job, 'tests', record({ tree: MERGED, merged_into: onMerge() }), { tree: MERGED }, 'ok\n');
    await rewrite(jobs, job, ({ workflow_result: _attachment, ...each }) => each);
    assert.deepEqual(await floor(jobs, job), unmet('no_reusable_pass', true));
    // Without a recorded tree, or on the iteration's own tree, an unproved pass on the current merge offers no Retry.
    await rewrite(jobs, job, ({ tree: _tree, ...each }) => each);
    assert.deepEqual(await floor(jobs, job), unmet('no_reusable_pass', false), 'no recorded tree');
    await rewrite(jobs, job, (each) => ({ ...each, tree: TREE }));
    assert.deepEqual(await floor(jobs, job), unmet('no_reusable_pass', false), 'the iteration\'s tree');
    // On an older merge, the same records stay stale: its Retry is open.
    assert.deepEqual(await floor(jobs, { ...job, target_commit: OTHER }), unmet('no_reusable_pass', true), 'an older target');
  });
  // A proof on another tree than the record's merge: unproved, its Retry on the worktree open.
  await withState(async ({ jobs, job: bare }) => {
    const job = { ...bare, target_commit: TARGET, base_commit: BASE };
    await putMeta(jobs, 1, TREE);
    await ended(jobs, job, 'tests', record({ tree: MERGED, merged_into: onMerge() }), { tree: OTHER }, 'ok\n');
    assert.deepEqual(await floor(jobs, job), unmet('no_reusable_pass', true));
  });
  // No readable evidence: met by its proof, refused at the evidence.
  await withState(async ({ jobs, job: bare }) => {
    const job = { ...bare, target_commit: TARGET, base_commit: BASE };
    await putMeta(jobs, 1, TREE);
    await ended(jobs, job, 'tests', record({ tree: MERGED, merged_into: onMerge() }), { tree: MERGED });
    assert.deepEqual(await floor(jobs, job), { met: false, unmet: [], noEvidence: TESTS_FLOOR, stale: [] });
  });
  // An Accept over a failure on the merge counts only on the iteration's tree.
  await withState(async ({ jobs, job: bare }) => {
    const job = { ...bare, target_commit: TARGET, base_commit: BASE };
    await putMeta(jobs, 1, TREE);
    await ended(jobs, job, 'tests', record({ outcome: 'failed', exit_code: 1, tree: MERGED, merged_into: onMerge() }), { tree: MERGED }, 'not ok\n');
    await rewrite(jobs, job, accept('failed'));
    assert.deepEqual(await floor(jobs, job), unmet('proof_gap', false));
  });
  // A reuse on the current merge of an earlier iteration's pass on an older merge, the same tree and command: met, citing that pass's log.
  await withState(async ({ jobs, job: bare }) => {
    const job = { ...bare, target_commit: TARGET, base_commit: BASE };
    const first = { ...job, iteration: 1 };
    await putMeta(jobs, 2, TREE);
    const original = await ended(jobs, first, 'tests', record({ tree: MERGED, merged_into: onMerge(OTHER) }), { tree: MERGED }, 'first\n');
    const source = await reusedSource(jobs, job, 'tests', { iteration: 1, record: await classicOf(jobs, first) }, MERGED, COMMAND);
    await ended(jobs, job, 'tests', { ...reuseOf(1), tree: MERGED, merged_into: onMerge() }, { tree: MERGED, source: source! });
    assert.deepEqual(await floor(jobs, job), { met: true });
    assert.deepEqual(await checkCommandEvidence(jobs, job, [await readCommandCheck(jobs, job, 'tests', MERGED, COMMAND, 'bypass')]), { status: 'pass', attempt: ref('tests', 1, original), path: `evidence/tests/${original}/output.log` });
    assert.deepEqual(await floor(jobs, { ...job, target_commit: OTHER }), unmet('no_reusable_pass', true), 'the reuse on an older merge');
  }, 2);
});
