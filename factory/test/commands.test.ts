// The command table of SF-138 (src/commands.ts): every command of the CLI in sf help with its usage
// line; a wrong argument count gives the command's one message, from the CLI (exit 2) and from sf
// serve's socket (bad_request) alike, both checked by checkArgs; the update gate follows the
// table's openWhileUpdating; the CLI's lookup of a command and the argument check as units.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { answerLines, checkArgs, cliCommand, type Command, COMMAND_LIST, COMMANDS, type Serve, socketCommand, socketName, UsageError, usageLine, usageMessage } from '../src/commands.js';
import { readCoordinator } from '../src/coordinator.js';
import { FactoryError } from '../src/errors.js';
import { checkDecisionAuthority } from '../src/execution/workflow-decisions.js';
import { socketHandler, type SocketHandlerOptions } from '../src/ipc-handlers.js';
import { callSocket, type IpcRequest, listenSocket, PLANNER_CHANGED } from '../src/ipc.js';
import { JobStore, now } from '../src/jobs.js';
import { startTime } from '../src/pid-lock.js';
import { sessionFile } from '../src/planner-session.js';
import { CheckStore } from '../src/task-check.js';
import { proposalId } from '../src/task-check-output.js';
import { taskSha256, writeTask } from '../src/task-file.js';
import { renderJiraPlan } from '../src/jira-plan.js';
import { saveRegistry } from '../src/registry.js';
import { TicketHistory } from '../src/ticket-history.js';
import { markerPath, writeMarker } from '../src/update.js';
import { act, fetchRaw, openStream } from './support/dashboard-client.js';
import { call, CLI, type Env, newEnv, newRepo, processEnv, putTask, refused, runCli, script, serve, stop, waitFor } from './support/harness.js';

const E2E = { timeout: 120_000 };

const CLI_COMMANDS = COMMAND_LIST.filter((command) => command.description !== undefined);

// Arguments the check accepts: a name for <workspace> and <ticket>, 1 for <N>, the first of a|b,
// a word for any other required one, none for an optional one; then each required flag with a word.
function positionalArgs(command: Command): string[] {
  return command.args.flatMap((token) => {
    if (token.startsWith('[')) {
      return [];
    }
    return token === '<workspace>' ? ['app'] : token === '<ticket>' ? ['T-1'] : token === '<N>' ? ['1'] : token.includes('|') ? [token.split('|')[0]!] : ['x'];
  });
}
const requiredFlags = (command: Command): string[] => (command.requiredFlags ?? []).flatMap((name) => [`--${name}`, 'x']);
const validArgs = (command: Command): string[] => [...positionalArgs(command), ...requiredFlags(command)];

// One argument too few, or one too many for a command that takes none; undefined for a command
// whose every count is right (sf queue hold [reason...]).
function wrongCount(command: Command): string[] | undefined {
  const valid = positionalArgs(command);
  if (valid.length > 0) {
    return [...valid.slice(0, -1), ...requiredFlags(command)];
  }
  return command.args.length === 0 ? ['extra'] : undefined;
}

const words = (command: Command): string[] => command.name.split(' ');

test('every command of the CLI is in sf help once, with its usage line; the lines keep their wording', async () => {
  const env = await newEnv('commands-help');
  const help = await runCli(env, ['help']);
  assert.equal(help.code, 0, help.stderr);
  const lines = help.stdout.split('\n');
  for (const command of CLI_COMMANDS) {
    assert.ok(lines.includes(usageLine(command)), `sf help lacks: ${usageLine(command)}`);
    // Not counting the lines of a group's command under the same first word (sf vision put under sf vision).
    const longer = CLI_COMMANDS.filter((other) => other.name.startsWith(`${command.name} `));
    assert.equal(lines.filter((line) => line.startsWith(`  sf ${command.name} `) && !longer.some((other) => line.startsWith(`  sf ${other.name} `))).length, 1, command.name);
  }
  assert.ok(lines.includes('  sf accept <workspace> <ticket>                        Accept a clean Claude review over a stopped gate (needs_human with gate_rounds, gate_budget or gate_failed) or a ledger stop (review_churn, review_disputed) or the Fix round limit (iteration_limit) or the workspace\'s tests or e2e specs (tests_failed, e2e_failed: without passing them; a check that could not run takes sf retry) and prepare the MR; on simplify_offered: skip the suggestions (listed on the Merge request screen)'));
  assert.ok(lines.includes('  sf retry <workspace> <ticket>                         Retry a transient MR preparation failure (fetch_failed, mr_serve_restarted, mr_interrupted, mr_commit_failed, mr_rebase_failed, mr_failed) or a stop of the guard (guard_hit, guard_terms_invalid, guard_failed) or a test or e2e command that could not run (tests_unavailable, e2e_unavailable) or a part whose earlier part has no prepared commit (builds_on_not_ready) without a new review; a failed push (mr_push_failed) goes again with sf approve --commit; before the first change: run the workflow step again that failed (own_step_failed, own_command_failed), whose command has no result (own_command_unknown) or that its sign-in or sandbox stopped (workflow_auth_refresh_required, sandbox_unavailable)'));
  assert.doesNotMatch(help.stdout, /push again/);
  // As they were written by hand before SF-138.
  assert.ok(lines.includes('  sf queue add <workspace> <ticket> [--at N]            Queue a planned ticket at position N (1-based; default: the end); sf serve starts it by itself when a slot is free, its lands_after tickets are merged, or completed without a change, and the Task check of its current Task file is ready'));
  assert.ok(lines.some((line) => /^ {2}sf checks \[workspace\] +The rule checks of each workspace \(checks\.json in the configuration directory, read at each use; you edit it\): each rule with its kind, pattern or limit, paths and message, then the file's problems; a line that ends with "early" is a rule that returns its violations to the developer before the reviews$/.test(line)));
  assert.ok(lines.includes('  sf queue on-limit resume-then-queue|resume-only|wait  What happens when a usage limit resets: resume the parked jobs, then start queued tickets again (default); resume them and hold the queue; or hold the queue and let you resume them'));
  assert.ok(lines.includes('  sf settle <workspace> <ticket> <id> accept|fix [note...]  Settle an escalated or contested finding of the ledger (needs_human): accept the risk, or the Implementer must fix it; the job goes on once nothing is left to settle'));
  // The socket's own requests are no commands of the CLI.
  for (const command of COMMAND_LIST.filter((entry) => entry.description === undefined)) {
    assert.ok(!lines.some((line) => line.startsWith(`  sf ${command.name} `) || line === `  sf ${command.name}`), command.name);
  }
  // SF-431: no pins group in the table, and no sf pins line in the help.
  assert.deepEqual(COMMAND_LIST.filter((command) => words(command)[0] === 'pins').map((command) => command.name), []);
  assert.ok(!lines.some((line) => /^ {2}sf pins\b/.test(line)), 'sf help has an sf pins line');
});

test('sf quickfix is an unknown command: exit 2 with the ordinary answer and the usage, and sf --help does not name it', async () => {
  const env = await newEnv('commands-quickfix');
  const help = await runCli(env, ['--help']);
  assert.equal(help.code, 0, help.stderr);
  assert.doesNotMatch(help.stdout, /quick-?\s?fix/i);
  for (const name of ['quickfix', 'no-such-command']) {
    const answer = await runCli(env, [name, 'app', 'T-1', 'words']);
    assert.deepEqual([answer.code, answer.stdout, answer.stderr], [2, '', `sf: unknown command "${name}".\n\n${help.stdout}`], name);
  }
});

test('sf retry: an accepted Retry prints the lines of its reply and does not fail, with an iteration and at a decision alike', () => {
  assert.deepEqual(answerLines(COMMANDS.retry, { state: 'needs_human', decision: 'x' }, {}), { lines: ['state: needs_human', 'decision: x'], failed: false });
  assert.deepEqual(answerLines(COMMANDS.retry, { state: 'preparing_mr', iteration: 2, branch: 'T-1-x' }, {}), { lines: ['state: preparing_mr', 'iteration: 2', 'branch: T-1-x'], failed: false });
});

test('the one argument message of a command is built from its arguments and flags', () => {
  assert.equal(usageMessage(COMMANDS.accept), 'accept needs <workspace> <ticket>.');
  assert.equal(usageMessage(COMMANDS.settle), 'settle needs <workspace> <ticket> <id> accept|fix [note...].');
  assert.equal(usageMessage(COMMANDS.approve), 'approve needs <workspace> <ticket> [--as-is] [--commit <oid>].');
  assert.equal(usageMessage(COMMANDS.queueAdd), 'queue add needs <workspace> <ticket> [--at N].');
  assert.equal(usageMessage(COMMANDS.queueOnLimit), 'queue on-limit needs resume-then-queue|resume-only|wait.');
  assert.equal(usageMessage(COMMANDS.queueList), 'queue list takes no arguments.');
  assert.equal(socketName(COMMANDS.queueOnLimit), 'queue-on-limit');
  assert.equal(socketName(COMMANDS.handedDone), 'handed-done');
});

test('checkArgs: the count and the a|b words, then the flags\' values and the names from left to right', () => {
  const usage = (message: string) => (error: unknown): boolean => error instanceof UsageError && error.code === 'bad_request' && error.message === message;
  const code = (expected: string) => (error: unknown): boolean => error instanceof FactoryError && !(error instanceof UsageError) && error.code === expected;
  assert.deepEqual(checkArgs(COMMANDS.say, ['app', 'T-1', 'hello', 'there']), { args: ['app', 'T-1', 'hello', 'there'], flags: {} });
  assert.deepEqual(checkArgs(COMMANDS.approve, ['app', '--as-is', 'T-1']).args, ['app', 'T-1']);
  assert.equal(checkArgs(COMMANDS.approve, ['app', 'T-1', '--as-is']).flags['as-is'], true);
  // The approved commit of a push (a workflow job pushes only with it), on sf approve and sf mr create.
  assert.equal(checkArgs(COMMANDS.approve, ['app', 'T-1', '--commit', 'a'.repeat(40)]).flags.commit, 'a'.repeat(40));
  assert.equal(checkArgs(COMMANDS.mrCreate, ['app', 'T-1', '--commit', 'b'.repeat(40)]).flags.commit, 'b'.repeat(40));
  assert.equal(checkArgs(COMMANDS.queueAdd, ['app', 'T-1', '--at', '3']).flags.at, '3');
  assert.throws(() => checkArgs(COMMANDS.settle, ['app', 'T-1', 'R1', 'maybe']), usage(usageMessage(COMMANDS.settle)));
  assert.throws(() => checkArgs(COMMANDS.queueOnLimit, ['later']), usage(usageMessage(COMMANDS.queueOnLimit)));
  assert.throws(() => checkArgs(COMMANDS.queueAdd, ['app', 'T-1', '--at', 'x']), usage('--at must be a whole number.'));
  assert.throws(() => checkArgs(COMMANDS.queueMove, ['app', 'T-1', 'x']), usage('N must be a whole number.'));
  assert.throws(() => checkArgs(COMMANDS.approve, ['app', 'T-1', '--bogus']), (error: unknown) => error instanceof UsageError && /--bogus/.test(error.message));
  assert.throws(() => checkArgs(COMMANDS.start, ['bad name', 'T-1']), code('invalid_name'));
  assert.throws(() => checkArgs(COMMANDS.start, ['app', 'not a ticket']), code('invalid_ticket'));
  // A flagless command takes a word that looks like a flag as it is.
  assert.equal(checkArgs(COMMANDS.say, ['app', 'T-1', '--verbose']).args[2], '--verbose');
});

test('sf decision: list prints each pending request on one line or that there is none; resolve refuses bad arguments and long reasons (bad_request) before anything is queued', async () => {
  const usage = (message: string) => (error: unknown): boolean => error instanceof UsageError && error.code === 'bad_request' && error.message === message;
  const id = 'a'.repeat(64);
  const head = 'b'.repeat(64);
  const offers = [{ action: 'settle_findings', payload: { type: 'array', required_ids: ['R1', 'R2'], choices: ['accept_risk', 'must_fix'] } }, { action: 'rerun_review', payload: { type: 'null' } }];
  assert.deepEqual(answerLines(COMMANDS.decisionList, { decisions: [] }, {}), { lines: ['No pending decisions.'], failed: false });
  assert.deepEqual(answerLines(COMMANDS.decisionList, { decisions: [{ id, category: 'reviewer_dispute', head: null, offers }, { id: head, category: 'cap_reached', head: id, offers: [offers[1]] }] }, {}).lines, [
    `request ${id} reviewer_dispute none [{"action":"settle_findings","payload":{"type":"array","required_ids":["R1","R2"],"choices":["accept_risk","must_fix"]}},{"action":"rerun_review","payload":{"type":"null"}}]`,
    `request ${head} cap_reached ${id} [{"action":"rerun_review","payload":{"type":"null"}}]`,
  ]);
  // A last review's triage: its request, then each comment in the review's order (its redacted text, path and line as JSON on one
  // line). The arbiter's proposals show only in frozen batches: a live one the list is given is not printed.
  const triage = [{ action: 'select_comments', payload: { type: 'string_array', known_ids: ['C1', 'C2'] } }, { action: 'dismiss_comments', payload: { type: 'null' } }];
  const comments = [{ id: 'C1', text: '[change] Use "x"\nnot [REDACTED]', path: 'src/a.ts', line: 7 }, { id: 'C2', text: '[question] Why?', path: null, line: null }];
  const proposal = `proposal ${id} none select_comments ["C1"] "Clear."`;
  assert.deepEqual(answerLines(COMMANDS.decisionList, { decisions: [{ id, category: 'last_review_comments', head: null, offers: triage, comments, proposal }] }, {}).lines, [
    `request ${id} last_review_comments none [{"action":"select_comments","payload":{"type":"string_array","known_ids":["C1","C2"]}},{"action":"dismiss_comments","payload":{"type":"null"}}]`,
    'comment C1 {"text":"[change] Use \\"x\\"\\nnot [REDACTED]","path":"src/a.ts","line":7}',
    'comment C2 {"text":"[question] Why?","path":null,"line":null}',
  ]);
  // A selection is a payload the CLI takes as it is.
  assert.equal(checkArgs(COMMANDS.decisionResolve, ['app', 'T-1', id, 'none', 'select_comments', '["C2","C1"]', 'fix', 'these']).args[5], '["C2","C1"]');
  const ok = ['app', 'T-1', id, 'none', 'settle_findings', '[{"id":"R1","choice":"must_fix"}]', 'R1', 'is', 'real.'];
  assert.deepEqual(checkArgs(COMMANDS.decisionResolve, ok).args, ok);
  assert.equal(checkArgs(COMMANDS.decisionResolve, ['app', 'T-1', id, head, 'stop', 'null', 'x'.repeat(2000)]).args.length, 7);
  // A reason of 2,000 UTF-16 units passes, one more is refused (an astral character counts two).
  assert.throws(() => checkArgs(COMMANDS.decisionResolve, ['app', 'T-1', id, head, 'stop', 'null', `${'x'.repeat(1999)}😀`]), usage('The reason must be at most 2000 characters.'));
  assert.throws(() => checkArgs(COMMANDS.decisionResolve, ['app', 'T-1', id.toUpperCase(), 'none', 'stop', 'null', 'r']), usage('The request must be the full sha256 that sf decision list shows.'));
  assert.throws(() => checkArgs(COMMANDS.decisionResolve, ['app', 'T-1', id, 'None', 'stop', 'null', 'r']), usage('The head must be none or the full sha256 that sf decision list shows.'));
  assert.throws(() => checkArgs(COMMANDS.decisionResolve, ['app', 'T-1', id, 'none', 'Stop', 'null', 'r']), usage('The action must be an action that sf decision list offers.'));
  for (const payload of ['{nope', '{"id":"R1"}', '"x"', '3']) {
    assert.throws(() => checkArgs(COMMANDS.decisionResolve, ['app', 'T-1', id, 'none', 'stop', payload, 'r']), usage('The payload must be JSON: null, or the array the offer asks for.'), payload);
  }
  assert.throws(() => checkArgs(COMMANDS.decisionResolve, ['app', 'T-1', id, 'none', 'stop', 'null']), usage(usageMessage(COMMANDS.decisionResolve)));
  // The run sends the answer (none: no head, none or null: no payload; the payload parsed) with the
  // Serve's authority, and shows the two IDs on their own lines.
  const asked: unknown[] = [];
  const resolve: Command = COMMANDS.decisionResolve;
  const serve = { execution: { resolveDecision: async (...args: unknown[]) => (asked.push(args), { request_id: id, resolution_id: head, state: 'aborted' }) } } as unknown as Parameters<Command['run']>[0];
  const result = await resolve.run(serve, ['app', 'T-1', id, 'none', 'stop', 'null', 'Too', 'costly.'], {}) as Record<string, unknown>;
  await resolve.run(serve, ['app', 'T-1', id, head, 'stop', 'none', 'Again.'], {});
  assert.deepEqual(asked, [['app', 'T-1', { request: id, head: null, action: 'stop', payload: null, reason: 'Too costly.' }, undefined], ['app', 'T-1', { request: id, head, action: 'stop', payload: null, reason: 'Again.' }, undefined]]);
  assert.deepEqual(answerLines(COMMANDS.decisionResolve, result, {}), { lines: [`request_id: ${id}`, `resolution_id: ${head}`], failed: false });
});

test('sf decision resolve is authorized by sf serve\'s local CLI socket handler alone: its commands carry the authority, the same command run without it is refused', async () => {
  const state = await mkdtemp(join(tmpdir(), 'sf-decision-socket-'));
  const id = 'a'.repeat(64);
  const execution = { resolveDecision: async (_w: string, _t: string, _answer: unknown, authority?: unknown) => (checkDecisionAuthority(authority), { request_id: id, resolution_id: id, state: 'needs_human' }) };
  try {
    const handler = socketHandler({ stateDir: state, testHooks: { socketCommands: false }, execution, onQueueChange: () => undefined, onCoordinatorChange: () => undefined } as unknown as SocketHandlerOptions);
    assert.deepEqual(await handler({ command: socketName(COMMANDS.decisionResolve), args: ['app', 'T-1', id, 'none', 'stop', 'null', 'r'] }), { request_id: id, resolution_id: id });
    // The dashboard and MCP reach Execution without the handler's Serve: no authority.
    await assert.rejects(Promise.resolve(COMMANDS.decisionResolve.run({ execution } as unknown as Serve, ['app', 'T-1', id, 'none', 'stop', 'null', 'r'])),
      (error: unknown) => error instanceof FactoryError && error.code === 'decision_authority_required');
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test('sf decide: the selector <workspace>/<ticket>@<64 lowercase hex> and the literal yes or no, refused before anything is sent; the receipt printed as batch <selector> <answer> <answered_at>, an exact repeat the same receipt; a stale batch\'s refusal passes through; the local CLI\'s authority goes with it', async () => {
  const usage = (message: string) => (error: unknown): boolean => error instanceof UsageError && error.code === 'bad_request' && error.message === message;
  const id = 'c'.repeat(64);
  const selector = `app/T-1@${id}`;
  assert.deepEqual(checkArgs(COMMANDS.decide, [selector, 'yes']).args, [selector, 'yes']);
  assert.deepEqual(checkArgs(COMMANDS.decide, ['software-factory/SF-388.2@' + id, 'no']).args, [`software-factory/SF-388.2@${id}`, 'no']);
  const badSelector = usage('The selector must be <workspace>/<ticket>@<batch-id> as sf decision list shows it.');
  for (const wrong of [`app/T-1@${id.toUpperCase()}`, `app/T-1@${id.slice(1)}`, `app/T-1@${id}0`, `App/T-1@${id}`, `app/-T@${id}`, `app/T-1/x@${id}`, `app@${id}`, `/T-1@${id}`, 'app/T-1', `app/T-1@@${id}`, `app/T 1@${id}`]) {
    assert.throws(() => checkArgs(COMMANDS.decide, [wrong, 'yes']), badSelector, wrong);
  }
  for (const answer of ['Yes', 'y', 'NO', 'true', '']) {
    assert.throws(() => checkArgs(COMMANDS.decide, [selector, answer]), (error: unknown) => error instanceof UsageError, answer);
  }
  assert.throws(() => checkArgs(COMMANDS.decide, [selector]), usage(usageMessage(COMMANDS.decide)));
  const asked: unknown[] = [];
  const receipt = { batch_id: id, answer: 'yes', answered_at: '2026-12-15T10:00:00.000Z' };
  const authority = { kind: 'local_cli' };
  const serve = { execution: { confirmDecisionBatch: async (...args: unknown[]) => (asked.push(args), receipt) }, decisionAuthority: authority } as unknown as Serve;
  const decide: Command = COMMANDS.decide;
  const first = await decide.run(serve, [selector, 'yes'], {}) as Record<string, unknown>;
  const again = await decide.run(serve, [selector, 'yes'], {}) as Record<string, unknown>;
  assert.deepEqual(first, again);
  assert.deepEqual(asked, [['app', 'T-1', id, 'yes', authority], ['app', 'T-1', id, 'yes', authority]]);
  assert.deepEqual(answerLines(COMMANDS.decide, first, {}), { lines: [`batch ${selector} yes 2026-12-15T10:00:00.000Z`], failed: false });
  const stale = new FactoryError('decision_batch_stale', 'The proposals changed since they were shown: show them again and answer anew.');
  const staleServe = { execution: { confirmDecisionBatch: async () => { throw stale; } } } as unknown as Serve;
  await assert.rejects(Promise.resolve(decide.run(staleServe, [selector, 'no'], {})), (error: unknown) => error === stale);
  // Through sf serve's socket handler: the local CLI's own authority reaches the Execution.
  const state = await mkdtemp(join(tmpdir(), 'sf-decide-socket-'));
  try {
    const execution = { confirmDecisionBatch: async (_w: string, _t: string, _b: string, answer: string, given?: unknown) => (checkDecisionAuthority(given, ['local_cli']), { ...receipt, answer }) };
    const handler = socketHandler({ stateDir: state, testHooks: { socketCommands: false }, execution, onQueueChange: () => undefined, onCoordinatorChange: () => undefined } as unknown as SocketHandlerOptions);
    assert.deepEqual(await handler({ command: socketName(COMMANDS.decide), args: [selector, 'no'] }), { selector, answer: 'no', answered_at: receipt.answered_at });
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test('sf decision list: each frozen batch with its kind and disposition and its proposal rows, a follow-up\'s bound rerun as its resolve command, each manual follow-up', () => {
  const id = 'a'.repeat(64);
  const batch = { selector: `app/T-1@${'c'.repeat(64)}`, kind: 'ordinary', disposition: 'pending', receipt: null, proposals: [{ request_id: id, head: null, action: 'rerun', reason: 'A fresh review.', payload: null }] };
  const rerun = `sf decision resolve app T-1 ${id} none rerun null <reason...>`;
  const lines = answerLines(COMMANDS.decisionList, {
    decisions: [{ id, category: 'reviewer_dispute', head: null, offers: [{ action: 'rerun', payload: { type: 'null' } }], rerun }],
    confirmation: { batches: [batch, { ...batch, kind: 'urgent', disposition: 'stale' }], manual_follow_up: ['d'.repeat(64)] },
  }, {}).lines;
  assert.deepEqual(lines, [
    `request ${id} reviewer_dispute none [{"action":"rerun","payload":{"type":"null"}}]`, rerun,
    `batch ${batch.selector} ordinary pending`, `proposal ${id} none rerun null "A fresh review."`,
    `batch ${batch.selector} urgent stale`, `proposal ${id} none rerun null "A fresh review."`,
    `Manual follow-up required: correction ${'d'.repeat(64)}`,
  ]);
  assert.deepEqual(answerLines(COMMANDS.decisionList, { decisions: [], confirmation: null }, {}).lines, ['No pending decisions.']);
});

test('checkArgs: string flag values; <workspace> and <ticket> checked as names, <sha256> as a full lowercase sha256, N still a whole number', () => {
  const usage = (message: string) => (error: unknown): boolean => error instanceof UsageError && error.message === message;
  const code = (expected: string) => (error: unknown): boolean => error instanceof FactoryError && !(error instanceof UsageError) && error.code === expected;
  const asked = checkArgs(COMMANDS.coordinatorAsk, ['--workspace', 'app', '--ticket', 'SF-9', 'Which base?']);
  assert.deepEqual([asked.args, { ...asked.flags }], [['Which base?'], { workspace: 'app', ticket: 'SF-9' }]);
  assert.deepEqual({ ...checkArgs(COMMANDS.coordinatorAsk, ['Which', 'base?']).flags }, {});
  assert.throws(() => checkArgs(COMMANDS.coordinatorAsk, ['--workspace', 'Bad Name', '--ticket', 'SF-9', 'Q?']), code('invalid_name'));
  assert.throws(() => checkArgs(COMMANDS.coordinatorAsk, ['--workspace', 'app', '--ticket', '../x', 'Q?']), code('invalid_ticket'));
  assert.throws(() => checkArgs(COMMANDS.coordinatorAsk, ['--workspace']), UsageError);
  const sha = 'a'.repeat(64);
  assert.deepEqual(checkArgs(COMMANDS.planApprove, ['app', 'T-1']).args, ['app', 'T-1']);
  assert.equal(checkArgs(COMMANDS.planApprove, ['app', 'T-1', '--sha256', sha]).flags.sha256, sha);
  for (const bad of ['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), '', ` ${sha}`]) {
    assert.throws(() => checkArgs(COMMANDS.planApprove, ['app', 'T-1', '--sha256', bad]), usage('--sha256 must be a full sha256: 64 lowercase hexadecimal digits.'), JSON.stringify(bad));
    // SF-379: the proposal id is checked the same way.
    assert.throws(() => checkArgs(COMMANDS.planApprove, ['app', 'T-1', '--sha256', sha, '--proposal', bad]), usage('--proposal must be a full sha256: 64 lowercase hexadecimal digits.'), JSON.stringify(bad));
  }
  const proposal = 'b'.repeat(64);
  assert.deepEqual({ ...checkArgs(COMMANDS.planApprove, ['app', 'T-1', '--sha256', sha, '--proposal', proposal]).flags }, { sha256: sha, proposal });
  assert.throws(() => checkArgs(COMMANDS.planApprove, ['app', 'T-1', '--proposal', proposal]), usage('--proposal needs --sha256.'));
  assert.throws(() => checkArgs(COMMANDS.planApprove, ['app']), usage('plan approve needs <workspace> <ticket> [--sha256 <sha256>] [--proposal <sha256>].'));
  assert.throws(() => checkArgs(COMMANDS.coordinatorWaitRequest, ['--timeout', 'soon']), usage('--timeout must be a whole number.'));
  // A group says its words.
  assert.throws(() => cliCommand(['plan']), usage('plan needs approve or refresh.'));
  assert.equal(cliCommand(['plan', 'refresh', 'app', 'T-1'])?.command, COMMANDS.planRefresh);
  assert.deepEqual(checkArgs(COMMANDS.planRefresh, ['app', 'ABC-1']).args, ['app', 'ABC-1']);
  assert.throws(() => checkArgs(COMMANDS.planRefresh, ['app']), usage('plan refresh needs <workspace> <ticket>.'));
  assert.throws(() => checkArgs(COMMANDS.planRefresh, ['app', 'ABC-1', '--sha256', 'a'.repeat(64)]), usage('plan refresh needs <workspace> <ticket>.'));
  assert.throws(() => checkArgs(COMMANDS.planRefresh, ['app!', 'ABC-1']), { code: 'invalid_name' });
  assert.throws(() => checkArgs(COMMANDS.planRefresh, ['app', 'ABC 1']), { code: 'invalid_ticket' });
  assert.throws(() => cliCommand(['plan', 'reject']), usage('unknown plan command "reject".'));
  assert.equal(cliCommand(['plan', 'approve', 'app', 'T-1'])?.command, COMMANDS.planApprove);
});

test('the CLI\'s lookup: one word or a group\'s two; a group without one of its words is a usage error; the socket\'s own requests are none', async () => {
  assert.equal(cliCommand(['accept', 'app', 'T-1'])?.command, COMMANDS.accept);
  assert.deepEqual(cliCommand(['queue', 'add', 'app', 'T-1'])?.args, ['app', 'T-1']);
  assert.equal(cliCommand(['mr', 'status', 'app', 'T-1'])?.command, COMMANDS.mrStatus);
  // sf screenshots confirm, the one command of its group, actor cli; the Execution checks the sha256 (screenshots_unconfirmable).
  assert.deepEqual(cliCommand(['screenshots', 'confirm', 'app', 'T-1', 'c'.repeat(64)]), { command: COMMANDS.screenshotsConfirm, args: ['app', 'T-1', 'c'.repeat(64)] });
  assert.equal(socketName(COMMANDS.screenshotsConfirm), 'screenshots-confirm');
  assert.ok(COMMAND_LIST.includes(COMMANDS.screenshotsConfirm));
  assert.notEqual((COMMANDS.screenshotsConfirm as Command).openWhileUpdating, true);
  assert.throws(() => cliCommand(['screenshots']), (error: unknown) => error instanceof UsageError && error.message === 'screenshots needs confirm.');
  assert.throws(() => checkArgs(COMMANDS.screenshotsConfirm, ['app', 'T-1']), (error: unknown) => error instanceof UsageError && error.message === 'screenshots confirm needs <workspace> <ticket> <sha256>.');
  const confirmed: unknown[] = [];
  const serve = { execution: { confirmScreenshots: async (...args: unknown[]) => confirmed.push(args) } } as unknown as Serve;
  await COMMANDS.screenshotsConfirm.run(serve, ['app', 'T-1', 'c'.repeat(64)]);
  assert.deepEqual(confirmed, [['app', 'T-1', 'c'.repeat(64), 'cli']]);
  // sf vision, and sf vision put: the group's own word wins over the command of the one word.
  assert.deepEqual(cliCommand(['vision']), { command: COMMANDS.vision, args: [] });
  assert.deepEqual(cliCommand(['vision', 'put', 'app', 'en', 'dir']), { command: COMMANDS.visionPut, args: ['app', 'en', 'dir'] });
  // sf skills only shows the skills: another word is an argument too many.
  assert.deepEqual(cliCommand(['skills']), { command: COMMANDS.skills, args: [] });
  assert.deepEqual(cliCommand(['skills', 'set', 'coordinator', 'tdd', 'on']), { command: COMMANDS.skills, args: ['set', 'coordinator', 'tdd', 'on'] });
  assert.throws(() => checkArgs(COMMANDS.skills, ['set', 'coordinator', 'tdd', 'on']), (error: unknown) => error instanceof UsageError && error.message === 'skills takes no arguments.');
  assert.throws(() => cliCommand(['mr']), (error: unknown) => error instanceof UsageError && error.message === 'mr needs create, merge, status, list or comments.');
  assert.throws(() => cliCommand(['mr', 'open']), (error: unknown) => error instanceof UsageError && error.message === 'unknown mr command "open".');
  assert.throws(() => cliCommand(['queue', 'bogus']), (error: unknown) => error instanceof UsageError && error.message === 'unknown queue command "bogus".');
  for (const name of ['status', 'serve', 'ping', 'check', 'fix', 'clean', 'serve-busy', 'digest']) {
    assert.equal(cliCommand([name]), undefined, name);
  }
  // SF-431: sf pins is gone, from the CLI and from the socket.
  for (const argv of [['pins'], ['pins', 'resolve', '1'], ['pins', 'clear']]) {
    assert.equal(cliCommand(argv), undefined, argv.join(' '));
  }
  for (const name of ['pins', 'pins-clear', 'pins-resolve']) {
    assert.equal(socketCommand(name), undefined, name);
  }
});

test('a wrong argument count gives the command\'s one message, from the CLI (exit 2, without sf serve) and from the socket (bad_request) alike', E2E, async () => {
  const env = await newEnv('commands-count');
  const fromCli = await Promise.all(CLI_COMMANDS.flatMap((command) => {
    const args = wrongCount(command);
    return args === undefined ? [] : [runCli(env, [...words(command), ...args]).then((result) => ({ command, result }))];
  }));
  // Every count is right only for those whose arguments may all be left out (their --clear instead).
  assert.deepEqual(CLI_COMMANDS.filter((command) => wrongCount(command) === undefined).map((command) => command.name), ['queue hold', 'coordinator status', 'coordinator link', 'norms', 'checks', 'worklog run']);
  for (const { command, result } of fromCli) {
    assert.equal(result.code, 2, `${command.name}: ${result.stderr}`);
    assert.ok(result.stderr.startsWith(`sf: ${usageMessage(command)}\n\nUsage:\n`), `${command.name}: ${result.stderr.slice(0, 200)}`);
  }
  const served = await serve(env);
  try {
    for (const command of COMMAND_LIST) {
      const args = wrongCount(command);
      if (args === undefined) {
        continue;
      }
      const response = await callSocket(env.state, { command: socketName(command), args });
      assert.deepEqual(response, { ok: false, error: { code: 'bad_request', message: usageMessage(command) } }, command.name);
    }
    // A flag the command does not take, refused by the socket as by the CLI.
    const flag = await callSocket(env.state, { command: socketName(COMMANDS.approve), args: ['app', 'T-1', '--bogus'] });
    assert.equal(flag.ok ? 'ok' : flag.error.code, 'bad_request');
    for (const [command, args] of [['queue-bogus', []], ['quickfix', ['app', 'T-1', 'words']]] as const) {
      const unknown = await callSocket(env.state, { command, args: [...args] });
      assert.deepEqual(unknown, { ok: false, error: { code: 'bad_request', message: `Unknown command "${command}".` } });
    }
  } finally {
    await stop(served);
  }
});

test('while sf update drains or builds, a command not open while updating is refused (update_in_progress) and an open one is not', E2E, async () => {
  const env = await newEnv('commands-gate');
  const served = await serve(env);
  try {
    await writeMarker(env.state, { phase: 'building', pid: process.pid, pid_start: startTime(process.pid) ?? null, start_commit: 'b'.repeat(40), paused: [], at: now() });
    for (const command of COMMAND_LIST) {
      const response = await callSocket(env.state, { command: socketName(command), args: validArgs(command) });
      const outcome = response.ok ? 'ok' : response.error.code;
      if (command.openWhileUpdating === true) {
        assert.notEqual(outcome, 'update_in_progress', command.name);
      } else {
        assert.equal(outcome, 'update_in_progress', command.name);
      }
    }
    assert.deepEqual(COMMAND_LIST.filter((command) => command.openWhileUpdating === true).map(socketName).sort(),
      ['check', 'checks', 'coordinator', 'coordinator-news', 'decision-list', 'digest-latest', 'mcp-port', 'mr-comments', 'mr-list', 'mr-status', 'norms', 'pause', 'ping', 'queue-list', 'serve-busy', 'skills', 'vision', 'worklog-list', 'worklog-show']);
    // From the CLI: refused with exit 1; the open pause reaches the job (there is none).
    const accept = await runCli(env, ['accept', 'app', 'T-1']);
    assert.equal(accept.code, 1);
    assert.match(accept.stderr, /^sf: The factory is being updated \(sf update\)/);
    const pause = await runCli(env, ['pause', 'app', 'T-1']);
    assert.equal(pause.code, 1);
    assert.doesNotMatch(pause.stderr, /being updated/);
  } finally {
    await rm(markerPath(env.state), { force: true });
    await stop(served);
  }
});

test('sf coordinator: the writes go through sf serve, which tells the open pages (a coordinator event) after each; the read prints the state; refusals exit 1', E2E, async () => {
  const env = await newEnv('commands-coordinator');
  const offline = await runCli(env, ['coordinator', 'status', 'Planning']);
  assert.equal(offline.code, 1);
  assert.match(offline.stderr, /sf serve is not running/);
  const served = await serve(env);
  const stream = await openStream(new URL('api/stream', served.dashboard!));
  try {
    await stream.next('coordinator');
    const events = (): number => stream.events.filter((event) => event.event === 'coordinator').length;
    const write = async (args: string[]): Promise<string> => {
      const before = events();
      const result = await runCli(env, ['coordinator', ...args]);
      assert.equal(result.code, 0, result.stderr);
      await stream.seen('coordinator', () => events() > before);
      return result.stdout;
    };
    assert.match(await write(['status', 'Planning', 'SF-210']), /^status: Planning SF-210 {2}\(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\)\nquestions: none\nlink: none\n$/);
    assert.equal(await write(['ask', 'Merge SF-204 first?']), 'q1\n');
    assert.equal(await write(['ask', 'Which base?']), 'q2\n');
    await write(['answered', 'q1']);
    assert.match(await write(['link', 'https://claude.ai/chat/abc']), /link: https:\/\/claude\.ai\/chat\/abc\n$/);
    const shown = await runCli(env, ['coordinator']);
    assert.equal(shown.code, 0, shown.stderr);
    assert.match(shown.stdout, /^status: Planning SF-210 .*\nquestions:\n {2}q2 {2}\S+ \S+ {2}Which base\?\nlink: https:\/\/claude\.ai\/chat\/abc\n$/);
    const before = events();
    for (const [args, message] of [
      [['link', 'https://claude.ai.evil.com/x'], /must be an https:\/\/claude\.ai\/ URL/], [['answered', 'q1'], /no open question "q1"; open: q2/],
      [['status', 'x'.repeat(2001)], /2001 characters; at most 2000/], [['status', 'x', '--clear'], /needs the status or --clear/],
    ] as const) {
      const refused = await runCli(env, ['coordinator', ...args]);
      assert.equal(refused.code, 1, args.join(' '));
      assert.match(refused.stderr, message, args.join(' '));
    }
    assert.equal(await write(['status', '--clear']), `status: none\nquestions:\n${shown.stdout.split('\n')[2]}\nlink: https://claude.ai/chat/abc\n`);
    assert.equal(events(), before + 1, 'only the writes that went through tell the pages');
    // A status of several lines, after -- as it starts with "-": its further lines under its first.
    assert.match(await write(['status', '--', '- SF-210 planned\n- SF-211 queued']), /^status: - SF-210 planned {2}\(.+\)\n {8}- SF-211 queued\nquestions:/);
  } finally {
    stream.close();
    await stop(served);
  }
});

test('sf coordinator news: told once through sf serve, also during an update, with --look and --all but not both, and no page hears of it', E2E, async () => {
  const both = 'coordinator news takes --look or --all, not both.';
  assert.throws(() => checkArgs(COMMANDS.coordinatorNews, ['--look', '--all']), (error: unknown) => error instanceof UsageError && error.message === both);
  for (const flags of [[], ['--look'], ['--all']]) {
    checkArgs(COMMANDS.coordinatorNews, flags);
  }
  const env = await newEnv('commands-news');
  const repo = await newRepo(env, 'commands-news-repo', false);
  await putTask(env, repo, 'T-1', 'Read me');
  const refusal = await runCli(env, ['coordinator', 'news', '--look', '--all']);
  assert.equal(refusal.code, 2);
  assert.ok(refusal.stderr.startsWith(`sf: ${both}\n`), refusal.stderr.slice(0, 200));
  const served = await serve(env);
  const stream = await openStream(new URL('api/stream', served.dashboard!));
  try {
    await stream.next('coordinator');
    const events = (): number => stream.events.filter((event) => event.event === 'coordinator').length;
    const news = async (...flags: string[]): Promise<string> => {
      const result = await runCli(env, ['coordinator', 'news', ...flags]);
      assert.equal(result.code, 0, result.stderr);
      return result.stdout;
    };
    assert.deepEqual(await callSocket(env.state, { command: 'coordinator-news', args: ['--look', '--all'] }), { ok: false, error: { code: 'bad_request', message: both } });
    assert.equal(await news(), 'nothing new\n');
    const at = now();
    await new CheckStore(env.state).write({
      workspace: 'app', ticket: 'T-1', sha256: taskSha256(await readFile(join(repo, '.software-factory', 'T-1.md'), 'utf8')), commit: null, status: 'checked',
      output: { paraphrase: 'Ready.', findings: [], files: [], verdict: 'ready' }, error: null, model: null, cost_usd: null, started_at: at, ended_at: at,
    });
    const told = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d {2}app\/T-1 {2}plan ready\n$/;
    const before = events();
    assert.match(await news('--look'), told);
    await writeMarker(env.state, { phase: 'building', pid: process.pid, pid_start: startTime(process.pid) ?? null, start_commit: 'b'.repeat(40), paused: [], at: now() });
    assert.match(await news(), told);
    assert.equal(await news(), 'nothing new\n');
    assert.match(await news('--all'), told);
    await rm(markerPath(env.state), { force: true });
    // The write after them is the one that the pages hear of.
    assert.equal((await runCli(env, ['coordinator', 'status', 'Planning'])).code, 0);
    await stream.seen('coordinator', () => events() > before);
    assert.equal(events(), before + 1);
  } finally {
    await rm(markerPath(env.state), { force: true });
    stream.close();
    await stop(served);
  }
});

test('sf plan approve: the saved revision, once per sha256 (a repeat keeps the first time), --sha256 binds the reviewed one; refusals; the pages get the tickets again', E2E, async () => {
  const env = await newEnv('commands-plan');
  const repo = await newRepo(env, 'commands-plan-repo', false);
  await putTask(env, repo, 'T-1', 'Approve me');
  const path = join(repo, '.software-factory', 'T-1.md');
  const served = await serve(env);
  const stream = await openStream(new URL('api/stream', served.dashboard!));
  try {
    await stream.next('tickets');
    const ticketEvents = (): number => stream.events.filter((event) => event.event === 'tickets').length;
    const sha = taskSha256(await readFile(path, 'utf8'));
    const before = ticketEvents();
    const first = await runCli(env, ['plan', 'approve', 'app', 'T-1']);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, new RegExp(`^sha256: ${sha}\napproved_at: (\\S+)\nrecorded: true\n$`));
    const approvedAt = /approved_at: (\S+)/.exec(first.stdout)![1]!;
    // The CLI's approval refreshes the pages, as the dashboard's does.
    await stream.seen('tickets', () => ticketEvents() > before);
    // The same revision again, bare or bound: the first time, nothing recorded.
    for (const args of [[], ['--sha256', sha]]) {
      const again = await runCli(env, ['plan', 'approve', 'app', 'T-1', ...args]);
      assert.equal(again.code, 0, again.stderr);
      assert.equal(again.stdout, `sha256: ${sha}\napproved_at: ${approvedAt}\nrecorded: false\n`);
    }
    const history = new TicketHistory(env.state);
    assert.deepEqual((await history.read('app', 'T-1')).filter((event) => event.kind === 'plan_approved').map((event) => [event.by, event.sha256, event.ts]), [['you', sha, approvedAt]]);
    // A new revision on disk: the reviewed sha256 is stale (task_changed, even though approved), bare approval records the new one.
    await writeFile(path, (await readFile(path, 'utf8')).replace('Change the README.', 'Change the README twice.'));
    const stale = await runCli(env, ['plan', 'approve', 'app', 'T-1', '--sha256', sha]);
    assert.equal(stale.code, 1);
    assert.match(stale.stderr, /changed since the revision you reviewed/);
    const fresh = await runCli(env, ['plan', 'approve', 'app', 'T-1']);
    assert.equal(fresh.code, 0, fresh.stderr);
    assert.match(fresh.stdout, /recorded: true/);
    assert.equal((await history.read('app', 'T-1')).filter((event) => event.kind === 'plan_approved').length, 2);
    // Refused: a malformed sha256 (exit 2, before sf serve), a missing Task, an unregistered workspace.
    const malformed = await runCli(env, ['plan', 'approve', 'app', 'T-1', '--sha256', sha.toUpperCase()]);
    assert.equal(malformed.code, 2);
    for (const [args, message] of [[['app', 'T-404'], /does not exist/], [['other', 'T-1'], /not registered/]] as const) {
      const refused = await runCli(env, ['plan', 'approve', ...args]);
      assert.equal(refused.code, 1, args.join(' '));
      assert.match(refused.stderr, message, args.join(' '));
    }
    // sf plan alone: its one word.
    const group = await runCli(env, ['plan']);
    assert.equal(group.code, 2);
    assert.match(group.stderr, /^sf: plan needs approve or refresh\./);
  } finally {
    stream.close();
    await stop(served);
  }
});

test('sf plan refresh: the saved Jira source read again over the version it starts from; changed and unchanged; A to B to A leaves an approval of A stale; refusals; only a change tells the pages', E2E, async () => {
  const env = await newEnv('commands-plan-refresh');
  const repo = await newRepo(env, 'commands-plan-refresh-repo', false);
  const site = 'example.atlassian.net';
  const hook = join(env.home, 'allow.sh');
  await writeFile(hook, '#!/bin/sh\ncat > /dev/null\n', { mode: 0o755 });
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, issue_import: { on: true, prefixes: ['ABC'], site, hook } } } }, env.config);
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo };
  await writeTask(workspace, 'ABC-1', renderJiraPlan('ABC-1', site, 'main', { title: 'Old', request: 'Old.\n' }), new JobStore(env.state), { createOnly: true, refreshJira: true });
  await putTask(env, repo, 'P-1', 'A planner Task');
  const path = join(repo, '.software-factory', 'ABC-1.md');
  const get = { tool: 'mcp__atlassian__getJiraIssue', input: { cloudId: site, issueIdOrKey: 'ABC-1', fields: ['*all'], expand: 'names' }, result: JSON.stringify({ key: 'ABC-1', fields: { summary: 'Export' }, names: { summary: 'Summary' } }) };
  const issue = (description: string) => ({ output: { found: true, problem: '', title: 'Export', description, comments: [], attachments: [] }, probes: [get] });
  await writeFile(join(env.home, 'fake-issue.json'), JSON.stringify({ issues: [issue('A.'), issue('A.'), issue('B.'), issue('A.')] }));
  const served = await serve(env);
  const stream = await openStream(new URL('api/stream', served.dashboard!));
  try {
    await stream.next('tickets');
    const ticketEvents = (): number => stream.events.filter((event) => event.event === 'tickets').length;
    const refresh = async (): Promise<{ stdout: string; text: string }> => {
      const result = await runCli(env, ['plan', 'refresh', 'app', 'ABC-1']);
      assert.equal(result.code, 0, result.stderr);
      return { stdout: result.stdout, text: await readFile(path, 'utf8') };
    };
    // Old to A: changed, the pages told.
    let before = ticketEvents();
    const first = await refresh();
    assert.equal(first.stdout, `changed: true\nsha256: ${taskSha256(first.text)}\njira_points: null\nJira plan refreshed.\n`);
    assert.ok(first.text.includes('A.') && !first.text.includes('Old.'), first.text);
    await stream.seen('tickets', () => ticketEvents() > before);
    const approved = await runCli(env, ['plan', 'approve', 'app', 'ABC-1', '--sha256', taskSha256(first.text)]);
    assert.equal(approved.code, 0, approved.stderr);
    // A again: unchanged, the same bytes, no page told.
    await new Promise((resolve) => setTimeout(resolve, 300));
    before = ticketEvents();
    const same = await refresh();
    assert.equal(same.stdout, `changed: false\nsha256: ${taskSha256(first.text)}\njira_points: null\nJira plan unchanged.\n`);
    assert.equal(same.text, first.text);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(ticketEvents(), before, 'an unchanged refresh tells no page');
    // B, then A again: a new revision, so the approval of the first A is stale.
    const b = await refresh();
    const again = await refresh();
    assert.notEqual(b.text, first.text);
    assert.equal(again.text.replace(/jira_(revision|snapshot_sha256): .*\n/g, ''), first.text.replace(/jira_(revision|snapshot_sha256): .*\n/g, ''));
    assert.notEqual(taskSha256(again.text), taskSha256(first.text));
    const stale = await runCli(env, ['plan', 'approve', 'app', 'ABC-1', '--sha256', taskSha256(first.text)]);
    assert.equal(stale.code, 1);
    assert.match(stale.stderr, /changed since the revision you reviewed/);
    // Refused: a planner Task, a missing Task, an unregistered workspace (exit 1), a wrong count (exit 2); no further read.
    for (const [args, message] of [[['app', 'P-1'], /This Task has no saved Jira source\./], [['app', 'ABC-404'], /does not exist/], [['other', 'ABC-1'], /not registered/]] as const) {
      const refused = await runCli(env, ['plan', 'refresh', ...args]);
      assert.equal(refused.code, 1, args.join(' '));
      assert.match(refused.stderr, message, args.join(' '));
    }
    assert.equal((await runCli(env, ['plan', 'refresh', 'app'])).code, 2);
    assert.equal((await readFile(join(env.home, 'fake-issue.log'), 'utf8')).trim().split('\n').length, 4);
  } finally {
    stream.close();
    await stop(served);
  }
});

// A ready check of the ticket's current Task file proposing points, as sf serve stores one (SF-379).
async function proposedCheck(env: { state: string }, text: string, points: 5): Promise<string> {
  const at = new Date().toISOString();
  const reason = 'Two modules and their tests.';
  const id = proposalId(taskSha256(text), at, points, reason);
  await new CheckStore(env.state).write({
    workspace: 'app', ticket: 'T-1', sha256: taskSha256(text), commit: null, status: 'checked', output: { paraphrase: 'Ready.', findings: [], files: [], verdict: 'ready' },
    error: null, model: null, cost_usd: null, started_at: at, ended_at: at, points_proposal: { points, split: false, reason, sha256: taskSha256(text), proposal_id: id },
  });
  return id;
}

test('sf plan approve --proposal (SF-379): plan only with a current proposal keeps the bytes; --sha256 and --proposal write points: 5 and approve that revision; stale retries and refusals', E2E, async () => {
  const env = await newEnv('commands-plan-points');
  const repo = await newRepo(env, 'commands-plan-points-repo', false);
  await putTask(env, repo, 'T-1', 'Point me');
  const path = join(repo, '.software-factory', 'T-1.md');
  const text = await readFile(path, 'utf8');
  const sha = taskSha256(text);
  const id = await proposedCheck(env, text, 5);
  await script(env, [{ write: { 'a.txt': 'a\n' } }]);
  const served = await serve(env);
  try {
    // Plan only, with a current proposal: approved, the Task file unchanged.
    const plan = await runCli(env, ['plan', 'approve', 'app', 'T-1', '--sha256', sha]);
    assert.equal(plan.code, 0, plan.stderr);
    assert.match(plan.stdout, new RegExp(`^sha256: ${sha}\n`));
    assert.equal(await readFile(path, 'utf8'), text);
    // Malformed digests and a proposal without the sha256: exit 2, before sf serve; nothing written.
    for (const args of [['--sha256', sha, '--proposal', id.toUpperCase()], ['--proposal', id], ['--sha256', sha.slice(1), '--proposal', id]]) {
      assert.equal((await runCli(env, ['plan', 'approve', 'app', 'T-1', ...args])).code, 2, args.join(' '));
    }
    // A wrong proposal id: task_changed, nothing written.
    const wrong = await runCli(env, ['plan', 'approve', 'app', 'T-1', '--sha256', sha, '--proposal', 'c'.repeat(64)]);
    assert.equal(wrong.code, 1);
    assert.match(wrong.stderr, /points estimate changed/);
    assert.equal(await readFile(path, 'utf8'), text);
    // Combined: points: 5 before the closing ---, every other byte kept; edited and plan_approved of the new revision.
    const both = await runCli(env, ['plan', 'approve', 'app', 'T-1', '--sha256', sha, '--proposal', id]);
    assert.equal(both.code, 0, both.stderr);
    const written = await readFile(path, 'utf8');
    assert.equal(written, text.replace('\n---\n', '\npoints: 5\n---\n'));
    assert.match(both.stdout, new RegExp(`^sha256: ${taskSha256(written)}\napproved_at: \\S+\nrecorded: true\n$`));
    const events = (await new TicketHistory(env.state).read('app', 'T-1')).map((event) => [event.kind, event.by, event.sha256]);
    assert.deepEqual(events.slice(-2), [['edited', 'you', taskSha256(written)], ['plan_approved', 'you', taskSha256(written)]]);
    // The old revision's retry is stale, combined or plan only.
    for (const args of [['--sha256', sha, '--proposal', id], ['--sha256', sha]]) {
      const stale = await runCli(env, ['plan', 'approve', 'app', 'T-1', ...args]);
      assert.equal(stale.code, 1, args.join(' '));
      assert.match(stale.stderr, /changed since/);
    }
    // Start freezes the saved points in the job (Goals reads them there).
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    assert.equal((await new JobStore(env.state).read('app', 'T-1'))!.points, 5);
  } finally {
    await stop(served);
  }
});

test('sf plan approve --proposal and the page\'s Approve plan and N points at once (SF-379): through sf serve\'s run queue, one writes points: 5 and approves, the other is task_changed; either may go first', E2E, async () => {
  const env = await newEnv('commands-plan-race');
  const repo = await newRepo(env, 'commands-plan-race-repo', false);
  await putTask(env, repo, 'T-1', 'Point me');
  const path = join(repo, '.software-factory', 'T-1.md');
  const history = new TicketHistory(env.state);
  const served = await serve(env);
  try {
    const base = new URL(served.dashboard!);
    // The CLI and the page over the same proposal of text; the page's POST after delay ms (0: the page
    // first, the CLI still starting; 300: the CLI first). Exactly one approves the revision it wrote.
    const race = async (text: string, delay: number): Promise<void> => {
      await writeFile(path, text);
      const sha = taskSha256(text);
      const id = await proposedCheck(env, text, 5);
      const before = (await history.read('app', 'T-1')).length;
      const [cli, page] = await Promise.all([
        runCli(env, ['plan', 'approve', 'app', 'T-1', '--sha256', sha, '--proposal', id]),
        new Promise((done) => setTimeout(done, delay)).then(() => act(base, 'api/tickets/app/T-1/plan-approve', { sha256: sha, proposal_id: id })),
      ]);
      const written = await readFile(path, 'utf8');
      const why = `delay ${delay}: cli ${cli.code} ${cli.stderr.trim()}; page ${page.status} ${page.body}`;
      assert.equal(written, text.replace('\n---\n', '\npoints: 5\n---\n'), why);
      assert.equal(written.match(/^points:/gm)?.length, 1, why);
      const outcomes = [cli.code === 0 ? 'approved' : cli.code === 1 && /changed since/.test(cli.stderr) ? 'task_changed' : `cli exit ${cli.code}`,
        page.status === 200 ? 'approved' : page.status === 409 ? JSON.parse(page.body).error.code : `page ${page.status}`];
      assert.deepEqual([...outcomes].sort(), ['approved', 'task_changed'], why);      const approved = cli.code === 0 ? /approved_at: (\S+)/.exec(cli.stdout)![1] : JSON.parse(page.body).result.approved_at;
      assert.deepEqual((await history.read('app', 'T-1')).slice(before).map((event) => [event.kind, event.by, event.sha256]), [['edited', 'you', taskSha256(written)], ['plan_approved', 'you', taskSha256(written)]], why);
      assert.equal((await history.read('app', 'T-1')).at(-1)!.ts, approved, why);
    };
    const text = await readFile(path, 'utf8');
    await race(text, 0);
    await race(text.replace('Change the README.', 'Change the README twice.'), 300);
  } finally {
    await stop(served);
  }
});

test('plan approval required (sf serve): check: skip still waits for it; Force is refused without it and skips only the check; an edit after Force is held again in sf queue list and the local sf health; the CLI\'s and the page\'s approvals wake the queue; the approval of the saved points: lets Start claim', { timeout: 240_000 }, async () => {
  const env = await newEnv('commands-approval');
  const repo = await newRepo(env, 'commands-approval-repo', false);
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nplanning:\n  approval: {mode: required}\n');
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo };
  const jobs = new JobStore(env.state);
  const front = (ticket: string, line: string): string => `---\nticket: ${ticket}\ntitle: Task ${ticket}\nbase: main\n${line}\n---\n\n# ${ticket}: Task ${ticket}\n\nChange the README.\n`;
  await writeTask(workspace, 'T-4', front('T-4', 'check: required'), jobs);
  await writeTask(workspace, 'T-2', front('T-2', 'check: skip'), jobs);
  await putTask(env, repo, 'T-1', 'Point me');
  const path = (ticket: string): string => join(repo, '.software-factory', `${ticket}.md`);
  await script(env, [{ write: { 'a.txt': 'a\n' } }, { write: { 'b.txt': 'b\n' } }, { write: { 'c.txt': 'c\n' } }]);
  const served = await serve(env);
  const ok = async (args: string[]): Promise<string> => {
    const result = await runCli(env, args);
    assert.equal(result.code, 0, `${args.join(' ')}: ${result.stderr}`);
    return result.stdout;
  };
  // The queue's own claim of the ticket, which no other event asks for: within 20 s.
  const claimed = async (ticket: string): Promise<void> => {
    const deadline = Date.now() + 20_000;
    while ((await jobs.read('app', ticket)) === undefined) {
      assert.ok(Date.now() < deadline, `${ticket} was not claimed`);
      await new Promise((done) => setTimeout(done, 100));
    }
  };
  const required = (ticket: string, text: string): RegExp => new RegExp(`app requires plan approval: the saved revision of \\.software-factory/${ticket}\\.md is not approved\\. Review it, then run: sf plan approve app ${ticket} --sha256 ${taskSha256(text)}`);
  try {
    await ok(['queue', 'hold']);
    await ok(['queue', 'add', 'app', 'T-4']);
    await ok(['queue', 'add', 'app', 'T-2']);
    // check: skip needs no plan check; the approval still holds it, and a Start by hand is refused.
    const listed = await ok(['queue', 'list']);
    assert.match(listed, /^ {2}1\. app\/T-4 {2}plan approval required$/m);
    assert.match(listed, /^ {2}2\. app\/T-2 {2}plan approval required$/m);
    const start = await refused(served, 'start', { workspace: 'app', ticket: 'T-2' });
    assert.equal(start.code, 'plan_approval_required');
    assert.match(start.message, required('T-2', await readFile(path('T-2'), 'utf8')));
    // Force without the approval: refused, nothing stored. Approved, T-4 waits for its check; Force skips only that.
    const force = await runCli(env, ['queue', 'force', 'app', 'T-4']);
    assert.equal(force.code, 1);
    assert.match(force.stderr, required('T-4', await readFile(path('T-4'), 'utf8')));
    await ok(['plan', 'approve', 'app', 'T-4']);
    assert.match(await ok(['queue', 'list']), /^ {2}1\. app\/T-4 {2}plan not checked$/m);
    await ok(['queue', 'force', 'app', 'T-4']);
    // An edit after Force: held again for its approval, still forced; the local sf health names it.
    await writeFile(path('T-4'), (await readFile(path('T-4'), 'utf8')).replace('Change the README.', 'Change the README twice.'));
    assert.match(await ok(['queue', 'list']), /^ {2}1\. app\/T-4 {2}forced \(Start anyway\) {2}plan approval required$/m);
    await ok(['queue', 'release']);
    const health = JSON.parse((await runCli(env, ['health', '--json'])).stdout) as Array<{ id: string; detail: string }>;
    assert.equal(health.find((check) => check.id === 'queue')?.detail, '2 queued; the head app/T-4: plan approval required');
    assert.deepEqual(await jobs.list(), []);
    // The CLI's approval of the edited revision wakes the queue: T-4 starts, forced past its check.
    await ok(['plan', 'approve', 'app', 'T-4']);
    await claimed('T-4');
    await waitFor(served, 'T-4', 'awaiting_review', 1);
    // The page's approval wakes it too: T-2 starts.
    const page = await act(new URL(served.dashboard!), 'api/tickets/app/T-2/plan-approve', { sha256: taskSha256(await readFile(path('T-2'), 'utf8')) });
    assert.equal(page.status, 200, page.body);
    await claimed('T-2');
    await waitFor(served, 'T-2', 'awaiting_review', 1);
    assert.match(await ok(['queue', 'list']), /queue: empty/);
    // The approval that writes the proposed points: approves the revision written, which Start claims.
    const text = await readFile(path('T-1'), 'utf8');
    assert.equal((await refused(served, 'start', { workspace: 'app', ticket: 'T-1' })).code, 'plan_approval_required');
    const id = await proposedCheck(env, text, 5);
    await ok(['plan', 'approve', 'app', 'T-1', '--sha256', taskSha256(text), '--proposal', id]);
    const written = await readFile(path('T-1'), 'utf8');
    assert.equal(written, text.replace('\n---\n', '\npoints: 5\n---\n'));
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    const job = (await jobs.read('app', 'T-1'))!;
    assert.deepEqual([job.points, job.task_sha256], [5, taskSha256(written)]);
  } finally {
    await stop(served);
  }
});

test('sf coordinator ask --workspace --ticket: the question is about that ticket; one of the two alone, an unknown workspace or a bad key is refused', E2E, async () => {
  const env = await newEnv('commands-ask');
  await newRepo(env, 'commands-ask-repo', false);
  const served = await serve(env);
  try {
    const asked = await runCli(env, ['coordinator', 'ask', '--workspace', 'app', '--ticket', 'NEW-1', 'Split it?']);
    assert.equal(asked.code, 0, asked.stderr);
    assert.equal(asked.stdout, 'q1\n');
    assert.deepEqual((await readCoordinator(env.state)).questions, [{ id: 'q1', text: 'Split it?', at: (await readCoordinator(env.state)).questions[0]!.at, workspace: 'app', ticket: 'NEW-1' }]);
    for (const [args, code, message] of [
      [['--workspace', 'app', 'Q?'], 1, /--workspace and --ticket together/], [['--ticket', 'T-1', 'Q?'], 1, /--workspace and --ticket together/],
      [['--workspace', 'other', '--ticket', 'T-1', 'Q?'], 1, /not registered/], [['--workspace', 'app', '--ticket', '../x', 'Q?'], 1, /ticket must be/],
    ] as const) {
      const refused = await runCli(env, ['coordinator', 'ask', ...args]);
      assert.equal(refused.code, code, args.join(' '));
      assert.match(refused.stderr, message, args.join(' '));
    }
    const answered = await runCli(env, ['coordinator', 'answered', 'q1']);
    assert.equal(answered.code, 0, answered.stderr);
    assert.deepEqual((await readCoordinator(env.state)).answered_questions.map((receipt) => [receipt.id, receipt.workspace, receipt.ticket]), [['q1', 'app', 'NEW-1']]);
  } finally {
    await stop(served);
  }
});

test('sf coordinator wait-request: exit 3 on its timeout, 0 with the time of a request the dashboard opened (before or after it started); a status answers the request; no coordinator event; a wrong flag exits 2', E2E, async () => {
  const env = await newEnv('commands-wait-request');
  const served = await serve(env);
  const stream = await openStream(new URL('api/stream', served.dashboard!));
  try {
    await stream.next('coordinator');
    const events = (): number => stream.events.filter((event) => event.event === 'coordinator').length;
    const before = events();
    const none = await runCli(env, ['coordinator', 'wait-request', '--timeout', '0']);
    assert.deepEqual([none.code, none.stdout], [3, 'no status request before the timeout\n']);
    // Started before the POST: it exits 0 once the request lands.
    const waiting = runCli(env, ['coordinator', 'wait-request']);
    await new Promise((done) => setTimeout(done, 300));
    const posted = await act(new URL(served.dashboard!), 'api/coordinator/request', {});
    assert.equal(posted.status, 200, posted.body);
    const woken = await waiting;
    assert.equal(woken.code, 0, woken.stderr);
    assert.match(woken.stdout, /^status requested at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\n$/);
    await stream.seen('coordinator', () => events() > before);
    // Open already: at once.
    const open = await runCli(env, ['coordinator', 'wait-request', '--timeout', '0']);
    assert.deepEqual([open.code, open.stdout], [0, woken.stdout]);
    assert.equal(events(), before + 1, 'only the POST told the pages');
    // A status answers it.
    assert.equal((await runCli(env, ['coordinator', 'status', 'Done'])).code, 0);
    const answered = await runCli(env, ['coordinator', 'wait-request', '--timeout', '0']);
    assert.deepEqual([answered.code, answered.stdout], [3, 'no status request before the timeout\n']);
    const wrong = await runCli(env, ['coordinator', 'wait-request', '--timeout', 'x']);
    assert.equal(wrong.code, 2);
    assert.match(wrong.stderr, /--timeout must be a whole number/);
  } finally {
    stream.close();
    await stop(served);
  }
});

test('sf worklog goes through sf serve; without the worklog block the reads answer, the actions are worklog_off, and no file is written', E2E, async () => {
  const env = await newEnv('commands-worklog');
  const served = await serve(env);
  try {
    const list = await runCli(env, ['worklog', 'list']);
    assert.equal(list.code, 0, list.stderr);
    assert.match(list.stdout, /^worklog: off, 8h 00m a day.*\nopen: none\nhistory: none\n$/);
    const run = await runCli(env, ['worklog', 'run']);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /The daily worklog is off/);
    const show = await runCli(env, ['worklog', 'show', '2026-11-10']);
    assert.equal(show.code, 1);
    assert.match(show.stderr, /There is no worklog for 2026-11-10/);
    assert.equal((await runCli(env, ['worklog', 'dismiss', '2026-11-10', 'sick'])).code, 2);
    assert.equal(existsSync(join(env.state, 'worklog')), false);
  } finally {
    await stop(served);
  }
});

// sf planner <args> as Claude Code runs a hook: the event on stdin, the session's markers in the environment.
function runHook(env: Env, args: string[], extra: Record<string, string>, input = '{}'): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'planner', ...args], { env: { ...processEnv(env), ...extra }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

test("the planning copy's hooks: waiting marks the plan the first time only, answered clears it, each change tells sf serve; another session, filtered Stops and no sf serve change nothing and exit 0", async () => {
  const env = await newEnv('commands-planner-hooks');
  const file = sessionFile(env.state, 'app', 'APP-12');
  await mkdir(join(env.state, 'planner', 'app'), { recursive: true });
  // The test process stands in for the session's script: alive, and never signalled here.
  const record = { workspace: 'app', ticket: 'APP-12', name: 'Planner app APP-12', id: 'id-1', pid: process.pid, started_at: new Date().toISOString() };
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  const markers = { SF_PLANNER_TICKET: 'APP-12', SF_PLANNER_ID: 'id-1' };
  const transcript = async (name: string, secondsAgo: number): Promise<string> => {
    const path = join(env.home, `${name}.jsonl`);
    await mkdir(env.home, { recursive: true });
    await writeFile(path, `${JSON.stringify({ type: 'user', timestamp: new Date(Date.now() - secondsAgo * 1000).toISOString(), message: { role: 'user', content: 'Plan APP-12' } })}\n`);
    return path;
  };
  const stale = JSON.stringify({ transcript_path: await transcript('stale', 600) });
  const live = JSON.stringify({ transcript_path: await transcript('live', 1) });
  const background = JSON.stringify({ transcript_path: await transcript('busy', 600), background_tasks: [{ id: 'agent-1' }] });
  const waitingSince = async (): Promise<string | undefined> => (JSON.parse(await readFile(file, 'utf8')) as { waiting_since?: string }).waiting_since;
  const quiet = async (args: string[], extra: Record<string, string>, input?: string): Promise<void> => {
    const result = await runHook(env, args, extra, input);
    assert.deepEqual([result.code, result.stdout, result.stderr], [0, '', ''], `${args.join(' ')} ${JSON.stringify(extra)}`);
  };

  // No sf serve listens: the mark is written all the same, serve_not_running stays quiet.
  const original = await readFile(file, 'utf8');
  // Another start's id or another ticket, a live exchange's Stop and a Stop while sub-agents run: nothing.
  for (const extra of [{ ...markers, SF_PLANNER_ID: 'id-2' }, { ...markers, SF_PLANNER_TICKET: 'APP-13' }, {}]) {
    await quiet(['waiting', 'app'], extra, stale);
    await quiet(['waiting', 'app', 'permission'], extra);
  }
  await quiet(['waiting', 'app'], markers, live);
  await quiet(['waiting', 'app'], markers, background);
  assert.equal(await readFile(file, 'utf8'), original);
  // An answer while nothing waits marks nothing: it records only its time (answered_at).
  await quiet(['answered', 'app'], markers);
  const { answered_at: answeredAt, ...rest } = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  assert.deepEqual([typeof answeredAt, rest], ['string', JSON.parse(original)]);

  await quiet(['waiting', 'app'], markers, stale);
  const first = await waitingSince();
  assert.equal(typeof first, 'string');
  await quiet(['waiting', 'app', 'permission'], markers);
  assert.equal(await waitingSince(), first);
  await quiet(['answered', 'app'], { ...markers, SF_PLANNER_ID: 'id-2' });
  assert.equal(await waitingSince(), first);
  await quiet(['answered', 'app'], markers);
  assert.equal(await waitingSince(), undefined);

  // sf serve listens: each change, and only a change, sends planner-changed with the workspace and ticket.
  const requests: IpcRequest[] = [];
  let answer: unknown = {};
  const socket = await listenSocket(env.state, async (request) => {
    requests.push(request);
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  });
  try {
    await quiet(['waiting', 'app', 'permission'], markers);
    await quiet(['waiting', 'app'], markers, stale);
    await quiet(['answered', 'app'], markers);
    await quiet(['answered', 'app'], markers);
    const told = { command: PLANNER_CHANGED, args: ['app', 'APP-12'] };
    assert.deepEqual(requests, [told, told]);
    // A refusal of sf serve's: one stderr line, exit 0, the mark written.
    answer = new FactoryError('bad_request', 'refused');
    const refused = await runHook(env, ['waiting', 'app', 'permission'], markers);
    assert.deepEqual([refused.code, refused.stdout, refused.stderr], [0, '', 'sf planner waiting: refused\n']);
    assert.equal(typeof (await waitingSince()), 'string');
  } finally {
    await socket.close();
  }
});

test("the planning copy's hooks are ordered by when they started: a Stop's hook held up before its mark (its event read late) does not mark the plan after the user's answer has run", async () => {
  const env = await newEnv('commands-planner-hook-order');
  const file = sessionFile(env.state, 'app', 'APP-12');
  await mkdir(join(env.state, 'planner', 'app'), { recursive: true });
  const record = { workspace: 'app', ticket: 'APP-12', name: 'Planner app APP-12', id: 'id-1', pid: process.pid, started_at: new Date().toISOString() };
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  const markers = { SF_PLANNER_TICKET: 'APP-12', SF_PLANNER_ID: 'id-1' };
  await mkdir(env.home, { recursive: true });
  const transcript = join(env.home, 'stale.jsonl');
  await writeFile(transcript, `${JSON.stringify({ type: 'user', timestamp: new Date(Date.now() - 600_000).toISOString(), message: { role: 'user', content: 'Plan APP-12' } })}\n`);
  // The Stop's hook starts first; its event arrives only after the answer's hook has finished.
  const waiting = spawn(process.execPath, [CLI, 'planner', 'waiting', 'app'], { env: { ...processEnv(env), ...markers }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  waiting.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const closed = new Promise<number | null>((resolve, reject) => {
    waiting.once('error', reject);
    waiting.once('close', resolve);
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const answered = await runHook(env, ['answered', 'app'], markers);
  assert.deepEqual([answered.code, answered.stdout, answered.stderr], [0, '', '']);
  const afterAnswer = JSON.parse(await readFile(file, 'utf8')) as { answered_at?: string; waiting_since?: string };
  assert.deepEqual([typeof afterAnswer.answered_at, afterAnswer.waiting_since], ['string', undefined]);
  waiting.stdin.end(JSON.stringify({ transcript_path: transcript }));
  assert.deepEqual([await closed, stderr], [0, '']);
  // The older wait set nothing: the plan does not wait, the answer's time stays.
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { ...record, answered_at: afterAnswer.answered_at });
});

test('a hook\'s waiting mark reaches the open pages: sf serve sends the tickets with planner_waiting_since, and null again after the answer or for a session on a job\'s result', E2E, async () => {
  const env = await newEnv('commands-planner-board');
  const repo = await newRepo(env, 'commands-planner-board-repo', false);
  await putTask(env, repo, 'T-1', 'Plan me');
  const file = sessionFile(env.state, 'app', 'T-1');
  await mkdir(join(env.state, 'planner', 'app'), { recursive: true });
  const record = { workspace: 'app', ticket: 'T-1', name: 'Planner app T-1', id: 'id-1', pid: process.pid, started_at: new Date().toISOString() };
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  const markers = { SF_PLANNER_TICKET: 'T-1', SF_PLANNER_ID: 'id-1' };
  const served = await serve(env);
  const stream = await openStream(new URL('api/stream', served.dashboard!));
  try {
    type Row = { ticket: string; planner_waiting_since: string | null };
    const rowOf = (payload: { tickets: Row[] }): Row | undefined => payload.tickets.find((row) => row.ticket === 'T-1');
    assert.equal(rowOf(await stream.next('tickets'))?.planner_waiting_since, null, 'on connect');
    const hook = async (args: string[]): Promise<void> => {
      const result = await runHook(env, args, markers);
      assert.deepEqual([result.code, result.stdout, result.stderr], [0, '', ''], args.join(' '));
    };
    const fromApi = async (): Promise<string | null | undefined> => rowOf(JSON.parse((await fetchRaw(new URL('api/tickets', served.dashboard!))).body))?.planner_waiting_since;

    // The events that tell (each a tickets event of the whole list, its row as the hook left it).
    await hook(['waiting', 'app', 'permission']);
    const since = (JSON.parse(await readFile(file, 'utf8')) as { waiting_since: string }).waiting_since;
    await stream.next('tickets', (data: { tickets: Row[] }) => rowOf(data)?.planner_waiting_since === since);
    assert.equal(await fromApi(), since);
    await hook(['answered', 'app']);
    await stream.next('tickets', (data: { tickets: Row[] }) => rowOf(data)?.planner_waiting_since === null);
    assert.equal(await fromApi(), null);

    // A session on a job's result is a discussion, not the plan: marked, but never shown waiting.
    await writeFile(file, `${JSON.stringify({ ...record, result_of: 1 }, null, 2)}\n`, { mode: 0o600 });
    const before = stream.events.filter((event) => event.event === 'tickets').length;
    await hook(['waiting', 'app', 'permission']);
    assert.equal(typeof (JSON.parse(await readFile(file, 'utf8')) as { waiting_since?: string }).waiting_since, 'string');
    await stream.seen('tickets', () => stream.events.filter((event) => event.event === 'tickets').length > before);
    assert.equal(rowOf(stream.events.filter((event) => event.event === 'tickets').at(-1)!.data as { tickets: Row[] })?.planner_waiting_since, null);
    assert.equal(await fromApi(), null);
  } finally {
    stream.close();
    await stop(served);
  }
});

test('sf serve\'s socket handler takes planner-changed with exactly a workspace and a ticket, also while an update runs, and tells onPlannerChanged', async () => {
  const state = await mkdtemp(join(tmpdir(), 'sf-planner-changed-'));
  const changed: Array<[string, string]> = [];
  try {
    const handler = socketHandler({
      stateDir: state, testHooks: { socketCommands: false }, onQueueChange: () => undefined, onCoordinatorChange: () => undefined,
      onPlannerChanged: (workspace: string, ticket: string) => changed.push([workspace, ticket]),
    } as unknown as SocketHandlerOptions);
    await writeMarker(state, { phase: 'building', pid: process.pid, pid_start: startTime(process.pid) ?? null, start_commit: 'b'.repeat(40), paused: [], at: now() });
    assert.deepEqual(await handler({ command: PLANNER_CHANGED, args: ['app', 'APP-12'] }), {});
    assert.deepEqual(changed, [['app', 'APP-12']]);
    for (const [args, code] of [[[], 'bad_request'], [['app'], 'bad_request'], [['app', 'APP-12', 'more'], 'bad_request'], [['../app', 'APP-12'], 'invalid_name'], [['app', 'not a ticket'], 'invalid_ticket']] as const) {
      await assert.rejects(handler({ command: PLANNER_CHANGED, args: [...args] }), (error: unknown) => error instanceof FactoryError && error.code === code, JSON.stringify(args));
    }
    assert.deepEqual(changed, [['app', 'APP-12']]);
    // Another command not open while updating is still refused.
    await assert.rejects(handler({ command: socketName(COMMANDS.accept), args: ['app', 'T-1'] }),
      (error: unknown) => error instanceof FactoryError && error.code === 'update_in_progress');
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});
