// A message of the user to a job that works (src/turn-input.ts, src/session.ts,
// src/execution/working-messages.ts): the session driver alone, on the fake Claude Code, puts what waits
// into the turn that runs, goes on to the message's own result, and takes what a turn left as the next
// one before idle; tellWorking alone, on a real job store and made ports, writes, accepts or gives up a
// message by what the job and its session are; unpublishedTexts reads what a cut left in a job's log. The whole way through sf serve and the runner is in
// workflow-message-entry.test.ts.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { type Job, JobStore } from '../src/jobs.js';
import type { JobScope, JobStorePort } from '../src/execution/ports.js';
import type { Live } from '../src/execution/shared.js';
import { messageAnswered, tellWorking, unpublishedTexts, waitingMessages } from '../src/execution/working-messages.js';
import { answered, sayMarker } from '../src/runner.js';
import { type FinishedTurn, type IdleOutcome, ImplementerSession, type SessionHooks, type SessionOptions } from '../src/session.js';
import { STALL_LEAD } from '../src/tool-stall.js';
import type { WaitingMessage } from '../src/turn-input.js';
import { FAKE, temp } from './support/harness.js';

// Runs fn with HOME set to a fresh folder holding the fake's turn scripts.
async function withFake<T>(name: string, turns: unknown[], fn: (home: string) => Promise<T>): Promise<T> {
  const home = join(temp, name);
  await rm(home, { recursive: true, force: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'fake-claude.json'), JSON.stringify({ turns }));
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    return await fn(home);
  } finally {
    process.env.HOME = saved;
  }
}

async function until(what: string, holds: () => boolean): Promise<void> {
  const end = Date.now() + 20_000;
  while (!holds()) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const STALLS = { toolStall: { afterMs: 200, checkMs: 40, probe: async () => 'none' as const } };

interface Run {
  session: ImplementerSession;
  // The messages that wait, as the job's folder holds them: one goes at the first answer after it.
  box: WaitingMessage[];
  // What the hooks were told, in their order: "prompt go", "text done", "call", "call ended", "told one", "result", "stuck", "stalled", "idle".
  log: string[];
  told: Array<{ id: string; attempt: string }>;
  turns: FinishedTurn[];
  outcomes: IdleOutcome[];
  say(id: string): boolean;
  idle(count?: number): Promise<IdleOutcome>;
}

const waits = (id: string): WaitingMessage => ({ id, text: `Message ${id}.`, say: sayMarker(id, undefined) });

function session(home: string, options: Partial<SessionOptions> = {}, hooks: Partial<SessionHooks> = {}, box: WaitingMessage[] = []): Run {
  const log: string[] = [];
  const run = { box, log, told: [], turns: [], outcomes: [] } as unknown as Run;
  const unanswered = new Set<string>();
  run.session = new ImplementerSession({ cwd: home, maxTurns: 5, claudePath: FAKE, ...options }, {
    prompt: async (prompt, _continued, _images, _by, _said, say) => {
      log.push(`prompt ${prompt}`);
      unanswered.clear();
      box.filter((message) => message.say === say).forEach((message) => unanswered.add(message.id));
    },
    message: async (message) => {
      const { content } = (message as { message?: { content?: Array<{ type: string; text?: string }> } }).message ?? {};
      log.push(...(content ?? []).map((block) => (block.type === 'text' ? `${message.type === 'user' ? 'replay' : 'text'} ${block.text}` : block.type === 'tool_use' ? 'call' : 'call ended')), ...(message.type === 'result' ? ['result'] : []));
      if (answered(message)) {
        box.splice(0, box.length, ...box.filter((one) => !unanswered.has(one.id)));
        unanswered.clear();
      }
    },
    waiting: async () => [...box],
    told: async (message, attempt) => {
      log.push(`told ${message.id}`);
      run.told.push({ id: message.id, attempt });
      unanswered.add(message.id);
    },
    turnFinished: async (turn) => void run.turns.push(turn),
    streamStuck: async () => void log.push('stuck'),
    toolStalled: async (_stall, action) => void log.push(`stalled ${action}`),
    idle: async (outcome) => {
      log.push('idle');
      run.outcomes.push(outcome);
    },
    ...hooks,
  });
  run.say = (id) => (box.push(waits(id)), run.session.wake());
  run.idle = async (count = 1) => {
    await until(`${count} idle: ${log.join(', ')}`, () => run.outcomes.length >= count);
    return run.outcomes[count - 1]!;
  };
  return run;
}

// The fake's log: each process it ran (its arguments and prompt) and each message it told.
async function fakeLines(home: string): Promise<Array<{ argv?: string[]; prompt?: string; told?: string; blocks?: unknown }>> {
  return (await readFile(join(home, 'fake-claude.log'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { argv?: string[] });
}
const processes = async (home: string): Promise<number> => (await fakeLines(home)).filter((line) => line.argv !== undefined).length;
const textOf = (outcome: IdleOutcome): string => (outcome.ok ? outcome.text : assert.fail(JSON.stringify(outcome)));

test('two messages during a command: the session has them right after its result, in their order and in the same turn; one result, one idle, and no replay reaches the message hook', async () => {
  await withFake('say-command', [{ hangTool: { endAfterMs: 1_500 }, text: 'done' }], async (home) => {
    const run = session(home);
    run.session.send('go', []);
    await until('the command', () => run.log.includes('call'));
    assert.deepEqual([run.say('1'), run.say('2')], [true, true]);
    assert.equal(textOf(await run.idle()), 'done');
    assert.deepEqual(run.log, ['prompt go', 'call', 'call ended', 'told 1', 'told 2', 'text done', 'result', 'idle']);
    assert.deepEqual(run.told.map((one) => one.attempt), [run.turns[0]!.attempt, run.turns[0]!.attempt]);
    assert.deepEqual([run.turns.length, run.box, await processes(home)], [1, [], 1]);
    await run.session.close();
  });
});

test('a message that waited before the turn goes in after the turn\'s first answer, never with its prompt', async () => {
  await withFake('say-before', [{ hangTool: { endAfterMs: 1_000 }, text: 'done' }], async (home) => {
    const run = session(home, {}, {}, [waits('1')]);
    run.session.send('/implement it', []);
    await run.idle();
    assert.deepEqual(run.log, ['prompt /implement it', 'call', 'call ended', 'told 1', 'text done', 'result', 'idle']);
    const [started, told] = await fakeLines(home);
    assert.deepEqual([started!.prompt, told!.told], ['/implement it', 'Message 1.']);
    assert.ok(started!.argv!.includes('--replay-user-messages'));
    await run.session.close();
  });
});

test('a message left at the result is a turn of its own in the same process: the last result\'s cost, and both texts, the newer one first', async () => {
  await withFake('say-left', [{ text: '# Report', messagesBeforeResult: 1, costTotal: 1, messageCost: 0.5 }], async (home) => {
    const run = session(home, {}, {}, [waits('1')]);
    run.session.send('go', []);
    const outcome = await run.idle();
    assert.equal(textOf(outcome), 'Message 1.\n# Report\n\n# Report');
    assert.equal(outcome.ok && outcome.result.total_cost_usd, 1.5);
    assert.deepEqual(run.log, ['prompt go', 'text # Report', 'result', 'told 1', 'text Message 1.\n# Report', 'result', 'idle']);
    assert.deepEqual([run.turns.map((turn) => [turn.costUsd, turn.end.kind]), run.told[0]!.attempt], [[[1.5, 'done']], run.turns[0]!.attempt]);
    assert.deepEqual([run.box, await processes(home)], [[], 1]);
    await run.session.close();
  });
});

test('two messages left at the result and joined into one turn: both told once, in their order, though only the last is replayed, without the grace time', async () => {
  await withFake('say-joined', [{ text: 'report', messagesBeforeResult: 2, joins: true }], async (home) => {
    const run = session(home, {}, {}, [waits('1'), waits('2')]);
    run.session.send('go', []);
    await run.idle();
    assert.deepEqual(run.log, ['prompt go', 'text report', 'result', 'told 1', 'told 2', 'text Message 1.\nMessage 2.\nreport', 'result', 'idle']);
    assert.deepEqual([run.box, run.turns.length, await processes(home)], [[], 1, 1]);
    await run.session.close();
  });
});

test('two joined messages that only the result lists: both told before the answer all the same, in their order, each once', async () => {
  await withFake('say-joined-late', [{ text: 'report', messagesBeforeResult: 2, joins: true, resultLists: true }], async (home) => {
    const run = session(home, {}, {}, [waits('1'), waits('2')]);
    run.session.send('go', []);
    await run.idle();
    assert.deepEqual(run.log, ['prompt go', 'text report', 'result', 'told 1', 'told 2', 'text Message 1.\nMessage 2.\nreport', 'result', 'idle']);
    assert.deepEqual([run.box, run.turns.length, await processes(home)], [[], 1, 1]);
    await run.session.close();
  });
});

test('two joined messages of which only the later one is proved when the process ends: that one is told, before the answer that was held for the other, and the other still waits for the next turn', async () => {
  await withFake('say-joined-cut', [{ text: 'report', messagesBeforeResult: 2, joins: true, resultLists: true, messageLeaves: true }, { text: 'third', messagesBeforeResult: 1 }], async (home) => {
    const run = session(home, {}, {}, [waits('1'), waits('2')]);
    run.session.send('go', []);
    assert.equal((await run.idle()).ok, false);
    assert.deepEqual(run.log, ['prompt go', 'text report', 'result', 'told 2', 'text Message 1.\nMessage 2.\nreport', 'idle']);
    assert.deepEqual(run.box.map((one) => one.id), ['1']);
    run.session.send('again', []);
    await run.idle(2);
    assert.deepEqual([run.told.map((one) => one.id), run.box], [['2', '1'], []]);
    await run.session.close();
  });
});

test('a stall while an answer is held for an older message\'s proof: only the proved message is sent again, and the other one is told in that turn', async () => {
  await withFake('say-joined-stall', [{ text: 'report', messagesBeforeResult: 2, joins: true, resultLists: true, messageHang: {} }, { text: 'after', messagesBeforeResult: 1 }], async (home) => {
    const run = session(home, STALLS, {}, [waits('1'), waits('2')]);
    run.session.send('go', []);
    await run.idle();
    const resent = run.log.find((entry) => entry.startsWith('prompt Message'));
    assert.ok(resent!.startsWith(`prompt Message 2.\n\n${STALL_LEAD}`), resent);
    assert.deepEqual([run.told.map((one) => one.id), run.box], [['2', '1'], []]);
    await run.session.close();
  });
});

test('the turn limit with a message put in: the message\'s own turn follows in the same process, and no continuation is asked for or sent', async () => {
  await withFake('say-limit', [{ tool: true, maxTurns: true, messagesBeforeResult: 1, text: 'after' }, { text: 'never' }], async (home) => {
    const run = session(home, { turnLimitContinues: 1 }, { turnLimit: async () => assert.fail('the turn goes on by itself') }, [waits('1')]);
    run.session.send('go', []);
    assert.equal(textOf(await run.idle()), 'Message 1.\nafter');
    assert.deepEqual(run.turns.map((turn) => turn.end.kind), ['done']);
    assert.deepEqual([run.log.filter((entry) => entry.startsWith('prompt')), await processes(home)], [['prompt go'], 1]);
    await run.session.close();
  });
});

test('a program that takes no message: the stream ends after the grace time, and the message is the next turn before idle, in the user\'s words alone, with the denied tools of the turn before it and the earlier text kept', async () => {
  await withFake('say-deaf', [{ text: 'report', deaf: true, messagesBeforeResult: 1, denials: ['WebFetch'] }, { text: 'seen' }], async (home) => {
    const run = session(home, { streamGraceMs: 300 }, {}, [waits('1')]);
    run.session.send('go', ['WebFetch', 'WebSearch']);
    const outcome = await run.idle();
    assert.equal(textOf(outcome), 'seen\n\nreport');
    assert.deepEqual(outcome.ok && outcome.denials, ['WebFetch']);
    assert.deepEqual(run.log, ['prompt go', 'text report', 'result', 'stuck', 'prompt Message 1.', 'text seen', 'result', 'idle']);
    const [first, second] = await fakeLines(home);
    const denied = (argv: string[]): string[] => argv.filter((arg) => arg.includes('WebSearch'));
    assert.deepEqual([second!.prompt, denied(second!.argv!)], ['Message 1.', denied(first!.argv!)]);
    assert.match(denied(first!.argv!).join(' '), /WebFetch,WebSearch/);
    assert.deepEqual([run.told, run.box], [[], []]);
    await run.session.close();
  });
});

test('a message\'s own part of a turn longer than the grace time goes on to its own result', async () => {
  await withFake('say-long', [{ text: 'report', messagesBeforeResult: 1, messageHang: { endAfterMs: 1_200 } }], async (home) => {
    const run = session(home, { streamGraceMs: 400 }, {}, [waits('1')]);
    run.session.send('go', []);
    assert.equal(textOf(await run.idle()), 'Message 1.\nreport\n\nreport');
    assert.deepEqual(run.log, ['prompt go', 'text report', 'result', 'told 1', 'call', 'call ended', 'text Message 1.\nreport', 'result', 'idle']);
    await run.session.close();
  });
});

test('a message that came back ends the grace time at once, also while its record is written', async () => {
  await withFake('say-slow-record', [{ text: 'report', messagesBeforeResult: 1 }], async (home) => {
    const box = [waits('1')];
    const run = session(home, { streamGraceMs: 200 }, { told: () => new Promise((resolve) => setTimeout(() => (box.pop(), resolve()), 800)) }, box);
    run.session.send('go', []);
    assert.equal(textOf(await run.idle()), 'Message 1.\nreport\n\nreport');
    assert.ok(!run.log.includes('stuck'), run.log.join(', '));
    await run.session.close();
  });
});

test('a message that comes back while the stuck stream is being recorded: the stream ends as recorded, and the message is the next turn', async () => {
  await withFake('say-stuck-race', [{ text: 'report', messagesBeforeResult: 1, leftAfterMs: 500 }, { text: 'seen' }], async (home) => {
    const log: string[] = [];
    const run = session(home, { streamGraceMs: 100 }, { streamStuck: () => new Promise((resolve) => setTimeout(() => (log.push('stuck'), resolve()), 1_000)) }, [waits('1')]);
    run.session.send('go', []);
    assert.equal(textOf(await run.idle()), 'seen\n\nreport');
    assert.deepEqual(run.log, ['prompt go', 'text report', 'result', 'prompt Message 1.', 'text seen', 'result', 'idle']);
    assert.deepEqual([run.told, run.box, await processes(home)], [[], [], 2]);
    await until('the stuck stream\'s record', () => log.length === 1);
    await run.session.close();
  });
});

test('a command that hangs in the messages\' own part ends the turn as a stall, its spend unknown; the messages are sent again, not the turn\'s prompt, and the earlier text and denied tools are kept', async () => {
  await withFake('say-stall', [{ text: 'report', messagesBeforeResult: 2, joins: true, messageHang: {}, denials: ['WebFetch'] }, { text: 'after' }], async (home) => {
    const run = session(home, STALLS, {}, [waits('1'), waits('2')]);
    run.session.send('/implement it', ['WebSearch']);
    const outcome = await run.idle();
    assert.deepEqual([textOf(outcome), outcome.ok && outcome.denials], ['after\n\nreport', ['WebFetch']]);
    const [first, resent] = run.log.filter((entry) => entry.startsWith('prompt'));
    assert.equal(first, 'prompt /implement it');
    assert.ok(resent!.startsWith(`prompt Message 1.\n\nMessage 2.\n\n${STALL_LEAD}`), resent);
    assert.ok(!resent!.includes('/implement'), resent);
    assert.deepEqual(run.log.filter((entry) => !entry.startsWith('prompt')), ['text report', 'result', 'told 1', 'told 2', 'call', 'stalled resent', 'text after', 'result', 'idle']);
    assert.deepEqual(run.turns.map((turn) => turn.end), [{ kind: 'stall', resent: true }, { kind: 'done' }]);
    // The first result's cost and tokens are not the whole turn's.
    assert.deepEqual([run.turns[0]!.result, run.turns[0]!.costUsd], [undefined, null]);
    await run.session.close();
  });
});

test('a command that hangs in the turn after one with a message\'s own part: that turn\'s own prompt is sent again', async () => {
  await withFake('say-stall-next', [{ text: 'report', messagesBeforeResult: 1 }, { hangTool: {} }, { text: 'after' }], async (home) => {
    const run = session(home, STALLS, {}, [waits('1')]);
    run.session.send('go', []);
    await run.idle();
    run.session.send('/implement it', []);
    await run.idle(2);
    const prompts = run.log.filter((entry) => entry.startsWith('prompt'));
    assert.ok(prompts.at(-1)!.startsWith(`prompt /implement it\n\n${STALL_LEAD}`), prompts.join(', '));
    await run.session.close();
  });
});

test('close() in a message\'s own part: the turn is interrupted with its spend unknown', async () => {
  await withFake('say-closed', [{ text: 'report', messagesBeforeResult: 1, messageHang: {} }], async (home) => {
    const run = session(home, {}, {}, [waits('1')]);
    run.session.send('go', []);
    await until('the message\'s command', () => run.log.includes('call'));
    await run.session.close();
    assert.deepEqual(run.turns.map((turn) => [turn.end.kind, turn.result, turn.costUsd]), [['interrupted', undefined, null]]);
  });
});

test('a session without the two hooks: no flag in the arguments, the prompt as it was, and wake() is false', async () => {
  await withFake('say-no-hooks', [{ hangTool: { endAfterMs: 300 }, text: 'done' }], async (home) => {
    const run = session(home, {}, { waiting: undefined, told: undefined } as unknown as Partial<SessionHooks>, [waits('1')]);
    run.session.send('go', []);
    assert.equal(run.session.wake(), false);
    assert.equal(textOf(await run.idle()), 'done');
    const lines = await fakeLines(home);
    assert.deepEqual([lines.length, lines[0]!.prompt, lines[0]!.argv!.includes('--replay-user-messages')], [1, 'go', false]);
    assert.deepEqual(run.log, ['prompt go', 'call', 'call ended', 'text done', 'result', 'idle']);
    await run.session.close();
  });
});

test('a failed turn and close() leave a message waiting: the next turn, also of another session, takes it', async () => {
  const failed = { text: 'half', deaf: true, messagesBeforeResult: 1, subtype: 'error_during_execution', errors: ['It broke.'] };
  await withFake('say-failed', [failed, { hangTool: {} }, { text: 'third', messagesBeforeResult: 1 }], async (home) => {
    const run = session(home, { streamGraceMs: 200 }, {}, [waits('1')]);
    run.session.send('go', []);
    assert.equal((await run.idle()).ok, false);
    assert.deepEqual([run.box.map((one) => one.id), run.told, run.session.wake()], [['1'], [], false]);
    run.session.send('again', []);
    await until('the command', () => run.log.includes('call'));
    assert.equal(run.session.wake(), true);
    await run.session.close();
    assert.deepEqual([run.box.map((one) => one.id), run.told, run.session.wake(), run.outcomes.length], [['1'], [], false, 1]);
    const next = session(home, {}, {}, run.box);
    next.session.send('resume', []);
    await next.idle();
    assert.deepEqual([next.told.map((one) => one.id), next.box], [['1'], []]);
    await next.session.close();
  });
});

test('a wake() during the last look is told before idle; once nothing runs, wake() is false and starts nothing', async () => {
  await withFake('say-last-look', [{ text: 'report' }, { text: 'seen' }, { text: 'never' }], async (home) => {
    let asked = false;
    const box: WaitingMessage[] = [];
    const run: Run = session(home, {}, {
      waiting: async () => {
        const found = [...box];
        if (run.turns.length === 1 && !asked) {
          asked = true;
          assert.equal(run.say('1'), true);
        }
        return found;
      },
    }, box);
    run.session.send('go', []);
    assert.equal(textOf(await run.idle()), 'seen\n\nreport');
    assert.deepEqual(run.log, ['prompt go', 'text report', 'result', 'prompt Message 1.', 'text seen', 'result', 'idle']);
    await run.session.ended;
    assert.deepEqual([run.say('2'), run.session.busy], [false, false]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual([run.outcomes.length, await processes(home)], [1, 2]);
    await run.session.close();
  });
});

test('messages that cannot be read: logged, and the turn goes on to its end', async (t) => {
  const errors = t.mock.method(console, 'error', () => undefined);
  await withFake('say-unreadable', [{ text: 'report' }], async (home) => {
    const run = session(home, {}, { waiting: async () => Promise.reject(new Error('The folder cannot be read.')) });
    run.session.send('go', []);
    assert.equal(textOf(await run.idle()), 'report');
    assert.ok(errors.mock.calls.some((call) => String(call.arguments[0]).includes('The folder cannot be read.')));
    await run.session.close();
  });
});

// ---------- tellWorking ----------

const SCOPE: JobScope = { workspace: 'app', ticket: 'T-1' };
const SAY = { id: '000001-a', message: 'Name the reader.' };
const ACCEPTED = { state: 'working', queued: false };

interface Told { jobs: JobStore; dir: string; held: () => boolean; tell(): ReturnType<typeof tellWorking>; events(type: string): Promise<Array<Record<string, unknown>>>; files(): Promise<string[]> }

// The ports of tellWorking: a real job store with a job, its held request, a lock whose holding can be
// asked, and the live session given.
async function telling(t: TestContext, extra: Partial<Job>, live?: { wake: () => boolean; ended?: Promise<void> }): Promise<Told> {
  const root = await mkdtemp(join(temp, 'tell-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const jobs = new JobStore(root);
  const at = '2026-12-24T10:00:00.000Z';
  await jobs.write({
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', base_commit: null, target_commit: null, worktree: null, prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false,
    state: 'working', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: at, updated_at: at, mr: null, ...extra,
  } as Job);
  const dir = jobs.dir('app', 'T-1');
  await mkdir(join(dir, 'queue'), { recursive: true });
  await writeFile(join(dir, 'queue', `.say-${SAY.id}.json`), JSON.stringify({ kind: 'say', message: SAY.message }));
  let locked = false;
  const holding = async <T>(value: boolean, work: () => Promise<T>): Promise<T> => {
    const before = locked;
    locked = value;
    try {
      return await work();
    } finally {
      locked = before;
    }
  };
  const store = { jobs } as unknown as JobStorePort;
  const sessions = { live: new Map(live === undefined ? [] : [['app/T-1', { session: { ended: Promise.resolve(), ...live } } as unknown as Live]]) };
  const locks = { locked: <T>(work: () => Promise<T>) => holding(true, work), unlocked: <T>(work: () => Promise<T>) => holding(false, work), gitLocked: () => assert.fail('no Git'), lockProc: undefined };
  return {
    jobs, dir, held: () => locked,
    tell: () => tellWorking({ store, locks, sessions }, SCOPE, SAY),
    events: async (type) => (await readFile(jobs.eventsPath('app', 'T-1'), 'utf8').catch(() => '')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type === type),
    files: async () => [...await readdir(join(dir, 'messages')).catch(() => []), ...await readdir(join(dir, 'queue'))].sort(),
  };
}

const KEPT = [`.said-${SAY.id}.json`, `${SAY.id}.json`];

test('tellWorking: a job that is gone or not in working gets undefined, and nothing is written', async (t) => {
  const told = await telling(t, { state: 'awaiting_review' }, { wake: () => assert.fail('not asked') });
  assert.equal(await told.tell(), undefined);
  assert.deepEqual([await told.files(), await told.events('user_action')], [[`.say-${SAY.id}.json`], []]);
  await rm(told.dir, { recursive: true });
  assert.equal(await told.tell(), undefined);
  assert.equal((await readdir(told.dir).catch(() => [])).length, 0);
});

test('tellWorking: a session that takes the message, or none at all: the file waits before wake(), a quick fix ends, one user_action, the request retired; the same request again adds nothing', async (t) => {
  for (const live of [true, false]) {
    let seen: string[] = [];
    const told: Told = await telling(t, { quick_fix: { from: 'ready_for_human_review', tree: 'a'.repeat(40), accepted: [] } }, live ? { wake: () => (assert.ok(told.held()), seen.push('woken'), true) } : undefined);
    assert.deepEqual(await told.tell(), ACCEPTED);
    assert.deepEqual([seen, await told.files()], [live ? ['woken'] : [], KEPT]);
    assert.equal((await told.jobs.read('app', 'T-1'))!.quick_fix, undefined);
    assert.deepEqual((await told.events('user_action')).map((event) => [event.action, event.iteration, event.request]), [['say', 1, SAY.id]]);
    assert.deepEqual(await waitingMessages(told.dir), [{ id: SAY.id, text: SAY.message, say: sayMarker(SAY.id, undefined) }]);
    // A runner that died before its answer: the next one applies the request again.
    assert.deepEqual(await told.tell(), ACCEPTED);
    assert.deepEqual([await told.files(), (await told.events('user_action')).length], [KEPT, 1]);
    await messageAnswered(told.dir, SAY.id);
    await messageAnswered(told.dir, SAY.id);
    assert.deepEqual(await waitingMessages(told.dir), []);
  }
});

test('tellWorking: a session that takes none any more is waited for with the lock given up and no file left; then the job\'s state decides', async (t) => {
  for (const after of ['awaiting_review', 'working'] as const) {
    let end = (): void => undefined;
    const ended = new Promise<void>((resolve) => (end = resolve));
    let asked = 0;
    const told: Told = await telling(t, {}, { wake: () => ((asked += 1), false), ended });
    const reply = told.tell();
    await until('the lock to be given up', () => asked === 1 && !told.held());
    assert.deepEqual([await told.files(), await told.events('user_action')], [[`.say-${SAY.id}.json`], []]);
    await told.jobs.write({ ...(await told.jobs.read('app', 'T-1'))!, state: after });
    end();
    // Still in working after its session ended: the message is the job's next turn's.
    assert.deepEqual(await reply, after === 'working' ? ACCEPTED : undefined);
    assert.deepEqual(await told.files(), after === 'working' ? KEPT : [`.say-${SAY.id}.json`]);
    assert.equal((await told.events('user_action')).length, after === 'working' ? 1 : 0);
  }
});

test('waitingMessages: the oldest first; a file that holds no message is logged and left, and a folder that cannot be read rejects', async (t) => {
  const { dir } = await telling(t, {});
  assert.deepEqual(await waitingMessages(dir), []);
  const errors = t.mock.method(console, 'error', () => undefined);
  await mkdir(join(dir, 'messages'));
  for (const [id, text] of [['2', '{"message":"two"}'], ['1', '{"message":"one"}'], ['0', '{"mess'], ['3', '{}'], ['.4', '{"message":"half written"}']] as const) {
    await writeFile(join(dir, 'messages', `${id}.json`), text);
  }
  assert.deepEqual((await waitingMessages(dir)).map((message) => message.text), ['one', 'two']);
  assert.equal(errors.mock.calls.length, 2);
  await rm(join(dir, 'messages'), { recursive: true });
  await writeFile(join(dir, 'messages'), '');
  await assert.rejects(waitingMessages(dir), { code: 'ENOTDIR' });
});

// ---------- unpublishedTexts ----------

test('unpublishedTexts: from the first text a message followed on, each successful one of the iteration, the newest first; none without such a message or of MR preparation; a log that cannot be read rejects', async (t) => {
  const { jobs, dir } = await telling(t, {});
  const path = jobs.eventsPath('app', 'T-1');
  const ts = '2026-12-24T10:00:00.000Z';
  const line = (record: object, iteration = 2): string => JSON.stringify({ ts, iteration, ...record });
  const prompt = (attempt: string, say?: string, iteration?: number): string => line({ prompt: 'p', by: say === undefined ? 'factory' : 'user', ...(say === undefined ? {} : { say }), attempt }, iteration);
  const text = (words: string, iteration?: number): string => line({ message: { type: 'assistant', message: { content: [{ type: 'text', text: words }] } } }, iteration);
  const result = (extra: object = {}, iteration?: number): string => line({ message: { type: 'result', subtype: 'success', is_error: false, result: 'its result', permission_denials: [], ...extra } }, iteration);
  const state = (to: string): string => JSON.stringify({ ts, state: { from: 'working', to } });
  // A message after the end of a turn was handled, or none at all: nothing to recover.
  const alone = [prompt('0'), text('handled'), result(), state('needs_human'), prompt('1', 'say: 0'), text('its answer'), result()];
  await writeFile(path, alone.join('\n'));
  assert.equal(await unpublishedTexts(path, 2, []), '');
  const lines = [
    ...alone.slice(0, 4), prompt('a', undefined, 1), text('published', 1), result({}, 1), prompt('a', 'say: 0', 1),
    prompt('b'), text('first'), prompt('b', 'say: 1'), result(), line({ type: 'turn_stream_stuck' }), prompt('b', 'say: 2'), prompt('b', 'say: 3'), text('half'), state('paused'),
    prompt('c'), result(), prompt('d', 'say: 4'), text('cut'), '{"ts":"2026-12-24T10:',
    prompt('e'), text('at its limit'), result({ subtype: 'error_max_turns', is_error: true }), prompt('e', 'say: 5'), state('needs_human'),
    state('preparing_mr'), prompt('f'), text('the MR text'), result(), state('needs_human'), prompt('g', 'say: 6 continuation: x'), text('not published'), result(), state('needs_human'),
    prompt('h'), text('the last before a dead runner'), result(),
  ];
  await writeFile(path, `${lines.join('\n')}\n`);
  assert.equal(await unpublishedTexts(path, 2, []), 'the last before a dead runner\n\nnot published\n\nits result\n\nfirst');
  assert.equal(await unpublishedTexts(path, 3, []), '');
  // A message accepted in working that was not told yet as the turn was cut after its result; it is left, unless told later.
  const say = (request: string): string => line({ type: 'user_action', action: 'say', request });
  let left: string[] | undefined = ['1'];
  const texts = async (...records: string[]): Promise<string> => (await writeFile(path, records.join('\n')), unpublishedTexts(path, 2, left));
  const report = [state('working'), prompt('a'), say('1'), text('the Report'), result()];
  assert.equal(await texts(...report), 'the Report', 'a dead runner');
  assert.equal(await texts(state('working'), prompt('a'), text('the Report'), result(), say('1'), state('paused')), 'the Report', 'accepted after the result, then a Pause');
  left = undefined;
  assert.equal(await texts(...report), 'the Report', 'the messages left cannot be read');
  left = [];
  assert.equal(await texts(...report, state('paused'), state('working'), prompt('b'), prompt('b', 'say: 1'), text('half'), state('paused')), 'the Report', 'told and answered by a later turn, which was cut too');
  left = ['1'];
  assert.equal(await texts(...report, prompt('b'), text('newer'), result()), 'newer\n\nthe Report', 'the next turn cut the same way');
  assert.equal(await texts(state('working'), prompt('a'), say('1'), prompt('a', 'say: 1'), state('paused'), state('working'), prompt('b'), text('the Report'), result(), state('paused')), 'the Report', 'told once and not answered: it still waits');
  // Nothing waited: no message, one answered in the turn (its user_action written after that too), one a stop's own route delivered, a "Go on." recorded at its stop, a Resume's message.
  left = [];
  assert.equal(await texts(state('working'), line({ prompt: 'p', by: 'user', attempt: 'a' }), say('1'), text('the Report'), result(), state('needs_human')), '');
  assert.equal(await texts(state('working'), prompt('a'), text('the Report'), result(), state('paused')), '');
  assert.equal(await texts(state('working'), prompt('a'), say('1'), prompt('a', 'say: 1'), text('the Report'), result(), state('paused')), '');
  assert.equal(await texts(state('working'), prompt('a'), prompt('a', 'say: 1'), text('the Report'), say('1'), result(), state('paused')), '');
  assert.equal(await texts(state('needs_human'), say('0'), state('working'), prompt('a', 'say: 1 continuation: x'), say('1'), text('the Report'), result(), state('paused')), '');
  await assert.rejects(unpublishedTexts(join(dir, 'gone.jsonl'), 2, []), { code: 'ENOENT' });
});
