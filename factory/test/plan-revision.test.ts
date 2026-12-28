// The plan revision's parts (src/plan-revision.ts, src/task-check-codex.ts, src/queue-store.ts): the
// findings both checks give, the prompt, the strict answer, runRevision with a fake runCodex (no
// sandbox, no bwrap or Codex off never launch; the read-only wrapper with both .software-factory
// folders hidden; redaction with the factory's tokens; the token cap; an unusable answer; the
// checkout removed on every way out, a cancel included), the Codex settings whatever
// SF_TASK_CHECK_CODEX says, the checkout at the record's exact commit, the sidecars and the attempts,
// the service under the updating marker and with a dependency that completed without a change, and the coordinator question. The rest of the service is
// tested in task-check-auto.test.ts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { answerQuestion, askQuestion, MAX_QUESTION_CHARS, readCoordinator } from '../src/coordinator.js';
import { FactoryError } from '../src/errors.js';
import { type CodexTask, GATE_SANDBOX_UNAVAILABLE, type GateOptions, runCodex } from '../src/gate.js';
import type { Execution } from '../src/execution.js';
import { type Job, type JobState, JobStore } from '../src/jobs.js';
import { droppedProtected, protectedLines } from '../src/plan-protection.js';
import { type PlanRevisionOptions, PlanRevisions, prepareRevision, type RevisionTarget } from '../src/plan-revision.js';
import { allowsFollowUp, boundaryAnswer } from '../src/plan-revision-admission.js';
import { type RevisionStance, revisionStance } from '../src/plan-revision-settings.js';
import { QueueStore, RunQueue } from '../src/queue.js';
import { revisionReason } from '../src/queue-plan.js';
import { type RecheckBoundary, REVISION_DIR, RevisionFiles } from '../src/queue-store.js';
import { saveRegistry, type Workspace } from '../src/registry.js';
import { Setup } from '../src/setup.js';
import { SKILL_BLOCKS_LINE } from '../src/skills.js';
import { type CheckRecord, checkoutAtCommit, checkSettings, codexSettings, currentCheckSha256, TaskChecks, type TaskChecksOptions, taskSha256, withPolicy } from '../src/task-check.js';
import {
  capQuestion, type CodexCheckSettings, combinedCounts, coordinatorQuestions, REVISION_SCHEMA, revisionQuestion, REVISION_TOOLS_SENTENCE, type RevisionCheckout, revisionFindings, revisionOutput, revisionPrompt, type RevisionRun, runRevision,
} from '../src/task-check-codex.js';
import { DEFAULT_TASK_CHECK_POLICY, gateReader } from '../src/task-check-settings.js';
import { TASK_DIR } from '../src/task-file.js';
import { taskWorkflow } from '../src/task-workflow.js';
import { TicketHistory } from '../src/ticket-history.js';
import { newMarker, removeMarker, updateMarked, writeMarker } from '../src/update.js';
import { renderJiraPlan, SNAPSHOT_CLOSE, SNAPSHOT_OPEN } from '../src/jira-plan.js';
import { loadWorkflow } from '../src/workflow.js';
import type { PlanRevisionPatch } from '../src/workflow-schema.js';

let temp: string;

before(async () => {
  temp = await realpath(await mkdtemp(join(process.env.TMPDIR ?? '/tmp', 'sf-plan-revision-')));
  // A home of this file's own: the wrapper's denials read the user's Claude settings there.
  process.env.HOME = join(temp, 'home');
  await mkdir(process.env.HOME, { recursive: true });
  // A temporary folder of its own too: the Task checks' directory (<tmp>/sf-task-checks-<uid>) the
  // checkouts are made in is this file's, never the machine's (which a sandbox may mount read-only).
  process.env.TMPDIR = join(temp, 'tmp');
  await mkdir(process.env.TMPDIR, { recursive: true });
});

// Installs one skill where this file's process looks for the installed ones, with their lock file.
async function installedSkill(name: string, body: string): Promise<void> {
  process.env.SF_SKILLS_DIR = join(temp, 'agents', 'skills');
  await mkdir(join(process.env.SF_SKILLS_DIR, name), { recursive: true });
  await writeFile(join(temp, 'agents', '.skill-lock.json'), JSON.stringify({ version: 3, skills: { [name]: { skillFolderHash: 'h' } } }));
  await writeFile(join(process.env.SF_SKILLS_DIR, name, 'SKILL.md'), `---\nname: ${name}\n---\n\n${body}\n`);
}

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

const TASK = '---\r\nticket: R-1\r\ntitle: Revise me\r\nbase: main\r\n---\r\n\r\n# R-1\r\n\r\nChange the README.\r\n';
const finding = (severity: 'blocker' | 'major' | 'nit', where = '## Behaviour', problem = `A ${severity}.`, kind: 'decision' | 'missing' = 'decision') => ({ kind, severity, where, problem, expected: 'Say which.' });

function record(): CheckRecord {
  return {
    workspace: 'app', ticket: 'R-1', sha256: taskSha256(TASK), commit: 'c'.repeat(40), status: 'checked', error: null, model: null, cost_usd: null,
    started_at: '2026-12-13T10:00:00.000Z', ended_at: '2026-12-13T10:01:00.000Z',
    output: { paraphrase: 'p', files: [], verdict: 'not_ready', findings: [finding('major', '## A', 'Same.'), finding('nit')] },
    codex: {
      reason: 'r', status: 'checked', error: null, model: null, tokens: { input: 1, cached_input: 0, output: 1 }, started_at: 'x', ended_at: 'y',
      output: { paraphrase: 'p', files: [], verdict: 'not_ready', findings: [finding('blocker', '## A', 'Same.'), finding('major', '## B', 'Codex only.')] },
    },
  };
}

test('revisionFindings combines both checks by kind, where and problem at the highest severity, with the checks that found each; the prompt holds the rules, every finding and the Task', () => {
  const findings = revisionFindings(record());
  assert.deepEqual(findings.map((item) => [item.severity, item.where, item.checkers]), [
    ['blocker', '## A', ['claude', 'codex']],
    ['nit', '## Behaviour', ['claude']],
    ['major', '## B', ['codex']],
  ]);
  assert.deepEqual(revisionFindings({ output: null }), []);
  // The decisions' counts: a finding Codex calls a blocker is one, though Claude called it a major.
  assert.deepEqual(combinedCounts(record()), { blocker: 1, major: 1, nit: 1 });
  const prompt = revisionPrompt('R-1', TASK, findings);
  assert.equal(prompt.split('\n')[0], 'You revise the Task file of ticket R-1 so that an Implementer, or the steps of its workflow where it has none, can carry it out without a design decision of their own: the findings below come from its plan check (the Claude check and the Codex check).');
  assert.equal(prompt.split('\n')[1], REVISION_TOOLS_SENTENCE);
  for (const words of ['targeted edits', 'repository-relative paths', 'architecture decision records (ADRs)', 'every decision the Task quotes', 'one string, task']) {
    assert.ok(prompt.includes(words), words);
  }
  assert.ok(prompt.includes('1. [blocker] [decision] ## A: Same. Expected: Say which. (found by the Claude check and the Codex check)'), prompt);
  assert.ok(prompt.includes('3. [major] [decision] ## B: Codex only. Expected: Say which. (found by the Codex check)'), prompt);
  assert.ok(prompt.endsWith(`<task>\n${TASK}\n</task>`));
});

test('the answer is strict: one string, task; anything else is refused', () => {
  assert.deepEqual(REVISION_SCHEMA, { type: 'object', properties: { task: { type: 'string' } }, required: ['task'], additionalProperties: false });
  assert.equal(revisionOutput.safeParse({ task: '' }).success, true);
  for (const bad of [{}, { task: 1 }, { task: 'x', extra: true }, ['x'], 'x', null]) {
    assert.equal(revisionOutput.safeParse(bad).success, false, JSON.stringify(bad));
  }
});

interface Rig {
  run: RevisionRun;
  settings: CodexCheckSettings;
  calls: Array<{ prompt: string; options: GateOptions }>;
  removed: () => number;
  root: string;
  work: string;
}

// A workspace with .software-factory, a checkout made by prepare (with a .software-factory of its own), a state directory.
async function rig(name: string, overrides: Partial<RevisionRun> = {}): Promise<Rig> {
  const work = join(temp, name, 'work');
  const root = join(temp, name, 'check-x', 'repo');
  const state = join(temp, name, 'state');
  await mkdir(join(work, TASK_DIR), { recursive: true });
  await mkdir(join(root, TASK_DIR), { recursive: true });
  await mkdir(state, { recursive: true });
  let removed = 0;
  const workspace: Workspace = { name: 'app', readCheckout: work, workCheckout: work };
  // Each run gets a checkout of its own, as checkoutAtCommit makes it; its removal takes it away.
  const prepare = async (): Promise<RevisionCheckout> => {
    await mkdir(join(root, TASK_DIR), { recursive: true });
    return { root, images: [], remove: async () => {
      removed += 1;
      await rm(join(temp, name, 'check-x'), { recursive: true, force: true });
    } };
  };
  const run: RevisionRun = {
    workspace, ticket: 'R-1', task: TASK, findings: revisionFindings(record()), record: record(), stateDir: state, worktreeRoot: join(temp, name, 'worktrees'), configDir: join(temp, name, 'config'),
    sandbox: true, signal: new AbortController().signal, prepare, ...overrides,
  };
  const settings: CodexCheckSettings = { gate: { on: true, codexPath: join(temp, 'codex') } as CodexCheckSettings['gate'], model: 'gpt-x', timeoutMs: 900_000, maxTokens: 10_000 };
  return { run, settings, calls: [], removed: () => removed, root, work };
}

type Answer = Awaited<ReturnType<typeof runCodex>>;
const tokens = { input: 100, cached_input: 10, output: 20 };
const answered = (output: unknown, extra: Partial<Answer> = {}): Answer => ({ ok: true, output, tokens, startedAt: 'a', endedAt: 'b', ...extra }) as Answer;

// A fake runCodex: logs the call and answers through the task's own parse.
function fakeCodex(rig: Rig, answer: (options: GateOptions) => Answer | Promise<Answer>): typeof runCodex {
  return (async <T>(prompt: string, options: GateOptions, task: CodexTask<T>) => {
    rig.calls.push({ prompt, options });
    const raw = await answer(options);
    if (!raw.ok) {
      return raw;
    }
    const parsed = task.parse(raw.output);
    return parsed.ok ? { ...raw, output: parsed.output } : { ok: false, message: parsed.message, tokens: raw.tokens, startedAt: 'a', endedAt: 'b' };
  }) as typeof runCodex;
}

const bwrap = (): string => '/usr/bin/bwrap';

test('runRevision fails closed: SF_SANDBOX off, no bwrap, a platform bwrap cannot hold and Codex off never launch; the first three are sandbox (nothing counted)', async () => {
  for (const [name, overrides, deps, kind, message] of [
    ['closed-off', { sandbox: false }, { findBwrap: bwrap }, 'sandbox', /SF_SANDBOX is off/],
    ['closed-bwrap', {}, { findBwrap: () => undefined }, 'sandbox', /no bwrap on PATH/],
  ] as const) {
    const r = await rig(name, overrides);
    let prepared = 0;
    r.run.prepare = async () => {
      prepared += 1;
      throw new Error('never');
    };
    const outcome = await runRevision(r.run, r.settings, { ...deps, runCodex: fakeCodex(r, () => answered({ task: TASK })) });
    assert.equal(outcome.ok, false);
    assert.equal(!outcome.ok && outcome.kind, kind);
    assert.match(!outcome.ok ? outcome.error : '', message);
    assert.equal(prepared, 0);
    assert.equal(r.calls.length, 0);
  }
  const off = await rig('closed-codex');
  const outcome = await runRevision(off.run, { ...off.settings, gate: { on: false, reason: 'SF_GATE=off' } as CodexCheckSettings['gate'] }, { findBwrap: bwrap, runCodex: fakeCodex(off, () => answered({ task: TASK })) });
  assert.deepEqual(outcome, { ok: false, kind: 'failed', error: 'Codex is not available (SF_GATE=off).', tokens: { input: 0, cached_input: 0, output: 0 } });
  assert.equal(off.calls.length, 0);
  // runCodex refusing to start without a sandbox it can hold: sandbox, the checkout removed.
  const platform = await rig('closed-platform');
  const refused = await runRevision(platform.run, platform.settings, { findBwrap: bwrap, runCodex: fakeCodex(platform, () => ({ ok: false, message: 'The plan revision did not start: it runs only inside bubblewrap, on Linux (gate_sandbox_unavailable).', code: GATE_SANDBOX_UNAVAILABLE, tokens, startedAt: 'a', endedAt: 'b' }) as Answer) });
  assert.equal(!refused.ok && refused.kind, 'sandbox');
  assert.equal(platform.removed(), 1);
});

test('runRevision runs Codex only inside the read-only wrapper, both .software-factory folders hidden, the gate\'s model and limits, read-only in the check\'s checkout; the text keeps the saved front matter; the checkout goes', async () => {
  const r = await rig('wrapped');
  const body = '---\nticket: R-1\ntitle: Something else\nbase: other\n---\n\n# R-1\n\nChange the README, line 3 of README.md.\n';
  const outcome = await runRevision(r.run, r.settings, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered({ task: body })) });
  assert.deepEqual(outcome, { ok: true, task: `---\r\nticket: R-1\r\ntitle: Revise me\r\nbase: main\r\n---\r\n\n# R-1\n\nChange the README, line 3 of README.md.\n`, tokens });
  assert.equal(r.calls.length, 1);
  const { options, prompt } = r.calls[0]!;
  assert.equal(options.cwd, r.root);
  assert.equal(options.bwrapPath, '/usr/bin/bwrap');
  assert.equal(options.model, 'gpt-x');
  assert.equal(options.timeoutMs, 900_000);
  assert.ok(options.wrapper !== undefined && options.wrapper.length > 0);
  const wrapper = options.wrapper!.join(' ');
  assert.ok(wrapper.includes(`--tmpfs ${join(r.work, TASK_DIR)}`), wrapper);
  assert.ok(wrapper.includes(`--tmpfs ${join(r.root, TASK_DIR)}`), wrapper);
  assert.ok(wrapper.includes(`--ro-bind ${r.root} ${r.root}`), wrapper);
  assert.ok(prompt.includes(REVISION_TOOLS_SENTENCE));
  assert.equal(r.removed(), 1);
});

test('runRevision redacts the text with the factory\'s tokens and the environment\'s values, and a failure\'s detail; usage over SF_GATE_MAX_TOKENS fails with its tokens; an unusable answer fails; the checkout goes each time', async () => {
  const r = await rig('redacted');
  const token = 'ab12'.repeat(16);
  await writeFile(join(r.run.stateDir, 'mcp-token'), `${token}\n`, { mode: 0o600 });
  process.env.SF_TEST_REVISION_SECRET = 'sekret-value-of-the-environment';
  try {
    const leaked = `${TASK}Use ${token} and sekret-value-of-the-environment.\n`;
    const outcome = await runRevision(r.run, r.settings, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered({ task: leaked })) });
    assert.equal(outcome.ok, true);
    assert.ok(outcome.ok && outcome.task.endsWith('Use [redacted] and [redacted].\n'), outcome.ok ? outcome.task : '');
  } finally {
    delete process.env.SF_TEST_REVISION_SECRET;
  }
  // A checkout that cannot be made: its error loses the factory's token too.
  const prepared = await runRevision({ ...r.run, prepare: async () => Promise.reject(new Error(`bad ref ${token}`)) }, r.settings, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered({ task: TASK })) });
  assert.equal(!prepared.ok && prepared.error, 'The plan revision could not prepare its checkout: bad ref [redacted]');
  // A failure whose detail shows a file of ~/.codex is withheld after its lead-in.
  const failed = await runRevision(r.run, r.settings, { findBwrap: bwrap, runCodex: fakeCodex(r, () => ({ ok: false, message: `Codex exited with code 1: cannot read ${process.env.HOME}/.codex/auth.json`, tokens, startedAt: 'a', endedAt: 'b' }) as Answer) });
  assert.equal(!failed.ok && failed.kind, 'failed');
  assert.ok(!failed.ok && !failed.error.includes('auth.json') && failed.error.startsWith('Codex exited with code ') && failed.error.endsWith('[withheld: it may hold the environment or a file outside the worktree]'), JSON.stringify(failed));
  assert.deepEqual(!failed.ok && failed.tokens, tokens);
  // Over the cap: failed, with the usage.
  const over = await runRevision(r.run, { ...r.settings, maxTokens: 50 }, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered({ task: TASK })) });
  assert.deepEqual(over, { ok: false, kind: 'failed', error: 'Codex used 120 tokens, over SF_GATE_MAX_TOKENS (50); its revision is not used.', tokens });
  // An answer that is not strict, one without a front matter and one with a NUL: failed.
  const loose = await runRevision(r.run, r.settings, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered({ task: TASK, note: 'extra' })) });
  assert.match(!loose.ok ? loose.error : '', /invalid revision/);
  const bare = await runRevision(r.run, r.settings, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered({ task: 'No front matter at all.' })) });
  assert.match(!bare.ok ? bare.error : '', /not a usable Task file/);
  const nul = await runRevision(r.run, r.settings, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered({ task: `${TASK}\0` })) });
  assert.match(!nul.ok ? nul.error : '', /not a usable Task file/);
  assert.equal(r.removed(), 6);
});

test('runRevision cancelled before it starts, during the run, or when its checkout cannot be made: nothing launched or counted, the checkout goes when it was made', async () => {
  const before = new AbortController();
  before.abort();
  const early = await rig('cancel-early', { signal: before.signal });
  assert.equal((await runRevision(early.run, early.settings, { findBwrap: bwrap, runCodex: fakeCodex(early, () => answered({ task: TASK })) })).ok, false);
  assert.equal(early.calls.length, 0);
  assert.equal(early.removed(), 0);
  const during = new AbortController();
  const mid = await rig('cancel-mid', { signal: during.signal });
  const outcome = await runRevision(mid.run, mid.settings, { findBwrap: bwrap, runCodex: fakeCodex(mid, () => {
    during.abort();
    return answered({ task: `${TASK}More.\n` });
  }) });
  assert.deepEqual(outcome, { ok: false, kind: 'cancelled', error: 'The plan revision was cancelled.', tokens });
  assert.equal(mid.removed(), 1);
  const missing = await rig('cancel-missing', { prepare: async () => Promise.reject(new FactoryError('commit_not_found', 'The commit the check read (cccccccccccc) is not in the work checkout.')) });
  const lost = await runRevision(missing.run, missing.settings, { findBwrap: bwrap, runCodex: fakeCodex(missing, () => answered({ task: TASK })) });
  assert.deepEqual(lost, { ok: false, kind: 'failed', error: 'The plan revision could not prepare its checkout: The commit the check read (cccccccccccc) is not in the work checkout.', tokens: { input: 0, cached_input: 0, output: 0 } });
  assert.equal(missing.calls.length, 0);
});

test('protected lines: a decisions section, quotations, approvals, waivers and grants must stay exactly; runRevision refuses a revision that drops or changes one and keeps one that only adds lines', async () => {
  const task = [
    '---', 'ticket: R-1', 'title: "Quoted in the front matter"', 'base: main', '---', '', '# R-1', '',
    '## Decisions', '', '- Rounds stay at two.', '- The user waived the e2e run.', '',
    '## Behaviour', '', 'Show “plan revised N/R” on the card.', '', 'The approval of 12 December holds.', '', 'Grant the job write access to docs/.', '', 'Change the README.', '', 'Say "ok".', '',
  ].join('\n');
  assert.deepEqual(protectedLines(task), [
    '## Decisions', '- Rounds stay at two.', '- The user waived the e2e run.',
    'Show “plan revised N/R” on the card.', 'The approval of 12 December holds.', 'Grant the job write access to docs/.',
  ]);
  const added = task.replace('Change the README.', 'Change the README.\nAdd one line to README.md.');
  assert.deepEqual(droppedProtected(task, added), []);
  // Indentation does not count; a reworded decision does.
  assert.deepEqual(droppedProtected(task, task.replace('- Rounds stay at two.', '   - Rounds stay at two.')), []);
  assert.deepEqual(droppedProtected(task, task.replace('- Rounds stay at two.', '- Rounds stay at three.')), ['- Rounds stay at two.']);
  assert.deepEqual(droppedProtected(task, task.replace('The approval of 12 December holds.\n', '')), ['The approval of 12 December holds.']);
  // Units: a quotation wrapped over two lines protects both lines of its paragraph.
  const wrapped = ['# R-1', '', 'The card says “plan revised', 'N/R” while it waits.', 'Nothing else changes.', '', 'Change the README.', ''].join('\n');
  assert.deepEqual(protectedLines(wrapped), ['The card says “plan revised', 'N/R” while it waits.', 'Nothing else changes.']);
  assert.deepEqual(droppedProtected(wrapped, wrapped.replace('N/R” while it waits.', 'N/R” for now.')), ['N/R” while it waits.']);
  // A waiver bullet with an indented continuation line: both lines; the next bullet is a unit of its own.
  const bullets = ['# R-1', '', '- The e2e run is waived', '  for this ticket only.', '- Run the unit tests.', ''].join('\n');
  assert.deepEqual(protectedLines(bullets), ['- The e2e run is waived', 'for this ticket only.']);
  // A decisions section keeps its subsections up to the next heading of its level or higher.
  const nested = ['# R-1', '', '## Decisions', '', '- Two rounds.', '', '### Limits', '', 'At most five rounds.', '', '## Behaviour', '', 'Change the README.', ''].join('\n');
  assert.deepEqual(protectedLines(nested), ['## Decisions', '- Two rounds.', '### Limits', 'At most five rounds.']);
  // A Files list where one bullet says approved: only that bullet.
  const filesList = ['# R-1', '', '## Files', '', '- src/a.ts: the new reader.', '- src/b.ts: approved by the user on 12 December.', '- src/c.ts: its test.', ''].join('\n');
  assert.deepEqual(protectedLines(filesList), ['- src/b.ts: approved by the user on 12 December.']);
  // Through runRevision: the reworded decision is refused as a failure, the added line is kept.
  const r = await rig('protected', { task });
  const refused = await runRevision(r.run, r.settings, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered({ task: task.replace('- The user waived the e2e run.', '- The e2e run is optional.') })) });
  assert.deepEqual(refused, { ok: false, kind: 'failed', error: 'The revision drops or changes 1 protected line of the Task (a decision, a quotation, an approval, a waiver or a grant); it is not used.', tokens });
  const kept = await runRevision(r.run, r.settings, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered({ task: added })) });
  assert.deepEqual(kept, { ok: true, task: added, tokens });
  assert.equal(r.removed(), 2);
});

test('runRevision in both modes: the case of the text frees the planner\'s own items only in the targeted mode, which without a case only adds; the ordinary mode keeps its prompt and its protection whatever the case is', async () => {
  const task = '---\nticket: R-1\ntitle: Revise me\nbase: main\n---\n\n# R-1\n\n## Decisions taken without asking\n\n- One module.\n\n## Files\n\n- src/a.ts\n';
  const edits = (old: string, next: string) => ({ edits: [{ findings: [1], old, new: next }], scope_add: [], scope_remove: [], answers: [{ finding: 1, result: 'fixed', reason: 'Done.', line: null }] });
  const [choice, added] = [edits('- One module.', '- Two modules.'), edits('- src/a.ts', '- src/a.ts\n- src/b.ts')];
  const findings = revisionFindings(record()).slice(0, 1);
  const r = await rig('cases', { task, findings });
  const targeted = (output: unknown, extra: Partial<RevisionRun>) => runRevision({ ...r.run, targeted: true, ...extra }, r.settings, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered(output)) });
  const saved = await targeted(choice, { lastWord: 'planner' });
  assert.equal(saved.ok && saved.task, task.replace('One module', 'Two modules'));
  for (const extra of [{ lastWord: 'other' }, { lastWord: 'unknown' }, {}] as const) {
    const refused = await targeted(choice, extra);
    assert.match(!refused.ok ? refused.error : '', /^The revision's answer cannot be used: edit 1 drops, changes or moves a protected line of the Task/);
    const kept = await targeted(added, extra);
    assert.equal(kept.ok && kept.task, task.replace('- src/a.ts', '- src/a.ts\n- src/b.ts'));
  }
  const changed = await targeted(edits('- src/a.ts', '- src/b.ts'), {});
  assert.match(!changed.ok ? changed.error : '', /a protected line of the Task \(every line, because no planner is known to have written it\)/);
  // The ordinary mode, also with a case.
  r.calls.length = 0;
  const ordinary = await runRevision({ ...r.run, lastWord: 'planner' }, r.settings, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered({ task: task.replace('One module', 'Two modules') })) });
  assert.deepEqual(ordinary, { ok: false, kind: 'failed', error: 'The revision drops or changes 1 protected line of the Task (a decision, a quotation, an approval, a waiver or a grant); it is not used.', tokens });
  assert.equal(r.calls[0]!.prompt, revisionPrompt('R-1', task, findings));
});

test('runRevision keeps a Jira plan\'s snapshot intact: a revision that changes the copied issue, drops a delimiter or the estimate\'s points is not staged; one that edits only the local notes is', async () => {
  const task = `${renderJiraPlan('R-1', 'example.atlassian.net', 'main', { title: 'Revise me', request: 'The issue.\n', jira_points: { issue: 'R-1', raw: 4, points: 5 } })}\n## Notes\n\nChange the README.\n`;
  const r = await rig('jira-snapshot', { task });
  const refusal = { ok: false, kind: 'failed', error: 'The revision is not a usable Task file: Restore the last imported Jira fields and try again.', tokens };
  for (const altered of [task.replace('The issue.', 'The issue, revised.'), task.replace(`${SNAPSHOT_CLOSE}\n`, ''), task.replace(`${SNAPSHOT_OPEN}\nThe issue.`, 'The issue.')]) {
    assert.notEqual(altered, task);
    assert.deepEqual(await runRevision(r.run, r.settings, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered({ task: altered })) }), refusal, altered);
  }
  // The answer's own front matter never counts: the saved one, with its estimate and points, is kept.
  const intact = task.replace('Change the README.', 'Change the README, line 3 of README.md.');
  const body = intact.replace('points: 5\n', '');
  assert.deepEqual(await runRevision(r.run, r.settings, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered({ task: body })) }), { ok: true, task: intact, tokens });
  assert.equal(r.removed(), 4);
});

test('the revision\'s list of skills: their blocks between the rules and the findings, from the installed skills; an empty list and none leave the prompt as it is; the names are told with a list alone, a failed run\'s too', async () => {
  await installedSkill('tdd', 'Red, then green.');
  const list = (names: string[]) => ({ names, file: 'workflows/_shared.yaml', field: 'planning.plan_revision.skills' });
  const plain = revisionPrompt('R-1', TASK, revisionFindings(record()));
  const r = await rig('listed');
  const withList = await runRevision(r.run, { ...r.settings, skills: list(['tdd']) }, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered({ task: TASK })) });
  assert.deepEqual(withList, { ok: true, task: TASK, tokens, names: { skills: ['tdd'], skills_omitted: [] } });
  const block = `${SKILL_BLOCKS_LINE}\n<skill name="tdd">\n---\nname: tdd\n---\n\nRed, then green.\n</skill>\n\n`;
  const { prompt } = r.calls[0]!;
  assert.ok(prompt.includes(`one string, task, holding the full text of the revised Task file.\n\n${block}Findings:\n1. `), prompt);
  assert.equal(prompt.replace(block, ''), plain);
  const empty = await runRevision(r.run, { ...r.settings, skills: list([]) }, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered({ task: TASK })) });
  assert.deepEqual([r.calls[1]!.prompt, empty.names], [plain, { skills: [], skills_omitted: [] }]);
  const none = await runRevision(r.run, r.settings, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered({ task: TASK })) });
  assert.deepEqual([r.calls[2]!.prompt, 'names' in none], [plain, false]);
  // The session got them, though its answer is not used.
  const failed = await runRevision(r.run, { ...r.settings, maxTokens: 1, skills: list(['tdd']) }, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered({ task: TASK })) });
  assert.deepEqual([failed.ok, failed.names], [false, { skills: ['tdd'], skills_omitted: [] }]);
});

test('a listed skill that is not installed fails the revision before its checkout is made, without a session, tokens or names', async () => {
  await installedSkill('tdd', 'Red, then green.');
  let prepared = 0;
  const r = await rig('unlisted', { prepare: async () => {
    prepared += 1;
    throw new Error('never');
  } });
  const outcome = await runRevision(r.run, { ...r.settings, skills: { names: ['tdd', 'gone'], file: 'workflows/app.yaml', field: 'planning.plan_revision.skills' } }, { findBwrap: bwrap, runCodex: fakeCodex(r, () => answered({ task: TASK })) });
  assert.deepEqual(outcome, {
    ok: false, kind: 'failed', tokens: { input: 0, cached_input: 0, output: 0 },
    error: 'workflows/app.yaml: planning.plan_revision.skills: Skill 2 ("gone") is not installed (sf skills lists the installed ones). Install it, or take it out of the list.',
  });
  assert.deepEqual([prepared, r.calls.length], [0, 0]);
});

test('codexSettings are the gate\'s whatever SF_TASK_CHECK_CODEX says: with the Codex check off the checks have none, the revision has them (900000 ms by default)', () => {
  const config = loadConfig({ ...process.env, SF_TASK_CHECK_CODEX: 'off', SF_GATE_TIMEOUT_MS: '', SF_GATE_MAX_TOKENS: '', SF_CODEX_MODEL: 'gpt-y' });
  assert.equal(checkSettings(config, temp).codex, undefined);
  const settings = codexSettings(config);
  assert.deepEqual(settings, { gate: config.gate, model: 'gpt-y', effort: config.codexEffort, timeoutMs: 900_000, maxTokens: config.gateMaxTokens });
  assert.deepEqual(checkSettings({ ...config, taskCheckCodex: 'auto' }, temp).codex, settings);
});

test('SF-412: the revision keeps the gate\'s Codex settings whatever the workspace\'s plan check policy says: a policy selecting Codex with its own model and effort changes the check\'s settings, never codexSettings or the settings it was applied to', () => {
  const config = loadConfig({ ...process.env, SF_TASK_CHECK_CODEX: 'off', SF_CODEX_MODEL: 'gpt-y', SF_CODEX_EFFORT: 'low' });
  const base = checkSettings(config, temp);
  const before = JSON.stringify(base);
  const applied = withPolicy(base, { enabled: true, executor: 'codex', claude: { effort: 'max' }, codex: { model: 'gpt-overlay', effort: 'xhigh' } });
  assert.deepEqual([applied.executor, applied.codex?.model, applied.codex?.effort, applied.codex?.overlay, applied.effort], ['codex', 'gpt-overlay', 'xhigh', { model: true, effort: true }, 'max']);
  assert.equal(JSON.stringify(base), before);
  assert.deepEqual(codexSettings(config), { gate: config.gate, model: 'gpt-y', effort: 'low', timeoutMs: config.gateTimeoutMs, maxTokens: config.gateMaxTokens });
  assert.deepEqual(base.codexDefaults, codexSettings(config));
  // Omitted: the switch off keeps Codex out of the check; claude drops it whatever the switch.
  assert.equal(withPolicy(base, { enabled: true, executor: undefined, claude: {}, codex: { model: 'gpt-overlay' } }).codex, undefined);
  assert.equal(withPolicy(checkSettings({ ...config, taskCheckCodex: 'auto' }, temp), { enabled: true, executor: 'claude', claude: {}, codex: {} }).codex, undefined);
  // Each omitted field inherits its own setting: only the model from the overlay.
  const partial = withPolicy(checkSettings({ ...config, taskCheckCodex: 'auto' }, temp), { enabled: true, executor: undefined, claude: {}, codex: { model: 'gpt-overlay' } });
  assert.deepEqual([partial.codex?.model, partial.codex?.effort, partial.codex?.overlay, partial.model, partial.effort], ['gpt-overlay', 'low', { model: true }, config.reviewModel, config.reviewEffort]);
});

// The stance of a workspace with revisions of two rounds, whose overlay gives the patch.
const stanceOf = (patch: PlanRevisionPatch = {}, { enabled = true, kind = 'on' as 'on' | 'off' } = {}): RevisionStance => revisionStance(enabled, {
  ...(kind === 'on' ? { kind } : { kind, reason: 'off' }), policy: { ...DEFAULT_TASK_CHECK_POLICY, revisionPatch: patch },
}, { planRevision: { rounds: 2, forceMajors: false } });

const NOTE: RecheckBoundary = { text_sha256: taskSha256(TASK), at: '2026-12-13T10:00:00.000Z', reason: 'after_revision' };
const startedAt = (at: string, fields: Partial<CheckRecord> = {}): CheckRecord => ({ ...record(), started_at: at, mode: 'full', ...fields });

test('SF-412: only a completed check with status checked that started after a boundary answers it: an earlier check, a failed one and a follow-up do not (a failed one is a result: failed_after); a manual check, always full, does', () => {
  // A note without the field needs a full check also while targeted revisions act.
  for (const stance of [stanceOf(), stanceOf({ targeted: true })]) {
    const answer = (found: CheckRecord | undefined, note = NOTE): string => boundaryAnswer(found, note, stance);
    assert.equal(answer(undefined), 'awaited');
    assert.equal(answer(startedAt('2026-12-13T09:59:59.999Z')), 'awaited');
    assert.equal(answer(startedAt('2026-12-13T10:00:00.000Z')), 'awaited');
    assert.equal(answer(startedAt('2026-12-13T10:00:00.001Z', { status: 'failed', output: null })), 'failed_after');
    assert.equal(answer(startedAt('2026-12-13T10:00:00.001Z', { mode: 'follow_up' })), 'awaited');
    assert.equal(answer(startedAt('2026-12-13T10:00:00.001Z')), 'answered');
    // A record without mode counts as full; a Codex primary's check answers like Claude's.
    const { mode: _mode, ...legacy } = startedAt('2026-12-13T10:00:01.000Z');
    assert.equal(answer(legacy, { ...NOTE, reason: 'after_landing' }), 'answered');
    assert.equal(answer(startedAt('2026-12-13T10:00:01.000Z', { executor: 'codex', codex_tokens: { input: 1, cached_input: 0, output: 1 } })), 'answered');
  }
});

test('a completed follow-up that started after the note of a targeted revision answers it while targeted revisions act: not at the note\'s time or before, not when it failed, not after a landing, and with the mode, the revisions or the automatic checks off only a full check does', () => {
  const note: RecheckBoundary = { ...NOTE, allow_follow_up: true };
  const followUp = (at: string, fields: Partial<CheckRecord> = {}): CheckRecord => startedAt(at, { mode: 'follow_up', ...fields });
  const on = stanceOf({ targeted: true });
  assert.equal(allowsFollowUp(note, on), true);
  assert.equal(boundaryAnswer(followUp('2026-12-13T10:00:00.001Z'), note, on), 'answered');
  assert.equal(boundaryAnswer(followUp('2026-12-13T10:00:00.000Z'), note, on), 'awaited');
  assert.equal(boundaryAnswer(followUp('2026-12-13T09:59:59.999Z'), note, on), 'awaited');
  assert.equal(boundaryAnswer(followUp('2026-12-13T10:00:00.001Z', { status: 'failed', output: null }), note, on), 'failed_after');
  assert.equal(boundaryAnswer(followUp('2026-12-13T10:00:00.001Z'), { ...note, reason: 'after_landing' }, on), 'awaited');
  for (const off of [stanceOf(), stanceOf({ targeted: false }), stanceOf({ targeted: true, enabled: false }), stanceOf({ targeted: true }, { enabled: false }), stanceOf({ targeted: true }, { kind: 'off' }), revisionStance(true, { kind: 'invalid', reason: 'r' }, {})]) {
    assert.equal(allowsFollowUp(note, off), false);
    assert.equal(boundaryAnswer(followUp('2026-12-13T10:00:00.001Z'), note, off), 'awaited');
    assert.equal(boundaryAnswer(startedAt('2026-12-13T10:00:00.001Z'), note, off), 'answered');
  }
});

test('prepareRevision makes the checkout at the record\'s exact commit (not the base\'s tip) and its removal takes it away; a commit the checkout lacks or that is none is commit_not_found', async () => {
  const repo = join(temp, 'exact');
  await mkdir(repo);
  const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  await writeFile(join(repo, 'README.md'), 'first\n');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
  const first = git('rev-parse', 'HEAD');
  await writeFile(join(repo, 'README.md'), 'second\n');
  git('commit', '-q', '-am', 'two');
  const workspace: Workspace = { name: 'app', readCheckout: repo, workCheckout: repo };
  const target: RevisionTarget = { workspace, ticket: 'R-1', task: TASK, textSha: taskSha256(TASK), record: { ...record(), commit: first }, findings: [], rounds: 0 };
  const checkout = await prepareRevision(target);
  assert.equal(await readFile(join(checkout.root, 'README.md'), 'utf8'), 'first\n');
  assert.deepEqual(checkout.images, []);
  await checkout.remove();
  assert.equal(existsSync(checkout.root), false);
  for (const commit of ['d'.repeat(40), null, 'main']) {
    await assert.rejects(prepareRevision({ ...target, record: { ...target.record, commit } }), (error: unknown) => error instanceof FactoryError && error.code === 'commit_not_found');
  }
  await assert.rejects(checkoutAtCommit(repo, '--help'), (error: unknown) => error instanceof FactoryError && error.code === 'commit_not_found');
});

test('RevisionFiles: the sidecars are strict, private and refuse links; the attempts are recorded atomically under the check\'s folder by name and read oldest first; names are checked', async () => {
  const state = join(temp, 'files');
  const files = new RevisionFiles(state);
  const ref = { workspace: 'app', ticket: 'R-1' };
  assert.equal(files.root, join(state, REVISION_DIR));
  assert.deepEqual(await files.tickets(), []);
  const meta = { intent_sha256: 'a'.repeat(64), new_sha256: 'b'.repeat(64), attempt: 'x', check_sha256: 'c'.repeat(64), check_started_at: '2026-12-13T09:59:00.000Z' };
  await files.stage(ref, 'text with spaces\nand lines\n', meta);
  assert.deepEqual(await files.staged(ref), { text: 'text with spaces\nand lines\n', meta });
  const boundary = { text_sha256: 'b'.repeat(64), at: '2026-12-13T10:00:00.000Z', reason: 'after_revision' as const };
  await files.writeBoundary(ref, boundary);
  assert.deepEqual(await files.boundary(ref), boundary);
  const intent = { text_sha256: 'b'.repeat(64), asked_at: '2026-12-13T10:00:00.000Z', reason: 'blockers', id: null };
  await files.writeQuestion(ref, intent);
  assert.deepEqual(await files.question(ref), intent);
  assert.deepEqual(await files.tickets(), [ref]);
  const dir = files.dir('app', 'R-1');
  assert.equal((await stat(join(dir, 'boundary.json'))).mode & 0o777, 0o600);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  // An unknown field, a wrong type and a file that is not JSON read as none.
  await writeFile(join(dir, 'boundary.json'), JSON.stringify({ ...boundary, extra: 1 }));
  assert.equal(await files.boundary(ref), undefined);
  await writeFile(join(dir, 'question.json'), JSON.stringify({ ...intent, id: 7 }));
  assert.equal(await files.question(ref), undefined);
  await writeFile(join(dir, 'staged.json'), 'not json');
  assert.equal(await files.staged(ref), undefined);
  // A link in a sidecar's place reads as none.
  await rm(join(dir, 'boundary.json'));
  await writeFile(join(temp, 'outside.json'), JSON.stringify(boundary));
  await symlink(join(temp, 'outside.json'), join(dir, 'boundary.json'));
  assert.equal(await files.boundary(ref), undefined);
  await files.removeBoundary(ref);
  assert.equal(existsSync(join(temp, 'outside.json')), true);
  // The attempts.
  const name = RevisionFiles.attemptName('c'.repeat(64), 2, '0123abcd');
  assert.equal(name, 'cccccccccccccccc.revision-2-0123abcd.json');
  assert.match(RevisionFiles.attemptName('c'.repeat(64), 1), /^c{16}\.revision-1-[0-9a-f]{8}\.json$/);
  const attempt = { at: '2026-12-13T10:05:00.000Z', round: 2, findings: revisionFindings(record()), tokens, input_sha256: 'a'.repeat(64), saved_sha256: null, error: null };
  await files.writeAttempt(ref, name, attempt);
  await files.writeAttempt(ref, RevisionFiles.attemptName('c'.repeat(64), 1, '89abcdef'), { ...attempt, at: '2026-12-13T10:00:00.000Z', round: 1, error: 'Codex timed out.' });
  assert.deepEqual(JSON.parse(await readFile(join(state, 'checks', 'app', 'R-1', name), 'utf8')), attempt);
  assert.deepEqual((await files.attempts(ref)).map((item) => [item.round, item.error]), [[1, 'Codex timed out.'], [2, null]]);
  // A record of another form (no time) or not JSON is left out.
  await writeFile(join(state, 'checks', 'app', 'R-1', RevisionFiles.attemptName('c'.repeat(64), 3, 'aaaaaaaa')), JSON.stringify({ round: 3 }));
  await writeFile(join(state, 'checks', 'app', 'R-1', RevisionFiles.attemptName('c'.repeat(64), 4, 'bbbbbbbb')), 'not json');
  assert.equal((await files.attempts(ref)).length, 2);
  for (const bad of ['../x.json', 'cccccccccccccccc.revision-0-0123abcd.json', 'x.json']) {
    await assert.rejects(files.writeAttempt(ref, bad, attempt), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_name');
  }
  assert.throws(() => files.dir('App', 'R-1'), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_name');
  assert.throws(() => files.dir('app', '../R-1'), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_ticket');
  await files.removeAll(ref);
  assert.deepEqual(await files.tickets(), []);
});

test('an updating marker written after a pass began: no revision starts; the next pass after it is gone starts it, and atWork names it while it runs', async () => {
  const dir = join(temp, 'updating');
  const work = join(dir, 'work');
  const state = join(dir, 'state');
  await mkdir(join(work, TASK_DIR), { recursive: true });
  await writeFile(join(work, TASK_DIR, 'R-1.md'), TASK);
  const resolve = async (): Promise<Workspace> => ({ name: 'app', readCheckout: work, workCheckout: work, planRevision: { rounds: 2, forceMajors: false } });
  const jobs = new JobStore(state);
  const store = new QueueStore(state, 1);
  await store.write({ ...(await store.read()), entries: [{ workspace: 'app', ticket: 'R-1', queued_at: '2026-12-13T10:00:00.000Z' }] });
  const checks = new TaskChecks({ stateDir: state, resolve } as unknown as TaskChecksOptions);
  await checks.store.write(record());
  const execution = { start: async () => assert.fail('no job starts'), fetchBase: async () => undefined, limitReset: async () => 'resumed' } as unknown as Execution;
  const queue = new RunQueue(store, execution, { dependencyStates: async () => [] } as unknown as Setup, jobs, { resolve });
  const marker = newMarker('draining', 'a'.repeat(40));
  let reads = 0;
  let marks = true;
  let end: () => void = () => undefined;
  const revised: string[] = [];
  const revisions = new PlanRevisions({
    stateDir: state, enabled: true, resolve, queue, checks, auto: () => undefined, jobs, history: new TicketHistory(state),
    // The pass reads the queue at its start; the second read is the last look before the revision starts.
    entries: async () => {
      if ((reads += 1) === 2 && marks) {
        await writeMarker(state, marker);
      }
      return (await store.read()).entries;
    },
    codex: { gate: { on: true, codexPath: '/bin/codex' } as CodexCheckSettings['gate'], model: 'gpt-x', timeoutMs: 1_000, maxTokens: 1_000 },
    revise: (target, _settings, signal) => new Promise((settled) => {
      revised.push(target.ticket);
      end = () => settled({ ok: false, kind: signal.aborted ? 'cancelled' : 'failed', error: 'Ended by the test.', tokens });
    }),
    sandboxMissing: () => undefined,
    questions: { ask: async () => assert.fail('nothing is asked'), answer: async () => undefined, recover: async () => undefined },
    updating: () => updateMarked(state),
  });
  try {
    await revisions.wake();
    assert.deepEqual([reads, updateMarked(state), revised, revisions.running, revisions.atWork], [2, true, [], false, []]);
    // A pass that begins under the marker starts none either.
    await revisions.wake();
    assert.deepEqual([revised, revisions.atWork], [[], []]);

    marks = false;
    await removeMarker(state);
    await revisions.wake();
    assert.deepEqual([revised, revisions.running, revisions.atWork], [['R-1'], true, [{ workspace: 'app', ticket: 'R-1' }]]);
    revisions.close();
    end();
    await revisions.idle();
    assert.deepEqual([revisions.running, revisions.atWork], [false, []]);
  } finally {
    revisions.close();
    queue.close();
    end();
  }
});

interface AfterRig {
  revisions: PlanRevisions;
  store: QueueStore;
  checks: TaskChecks;
  task: string;
  // The Task file as it is on disk.
  text: () => Promise<string>;
  // Writes the job of a ticket that R-1 lands after.
  put: (ticket: string, state: JobState, extra?: Partial<Job>) => Promise<void>;
  watched: () => Promise<string[] | undefined>;
  revised: () => number;
  // Ends the revision under way with a revised text.
  end: () => void;
  // The checks asked for, by reason, and the bases fetched.
  asked: string[];
  fetches: string[];
  close: () => void;
}

// The queued R-1, not ready, that lands after the tickets of after, over a real queue, job store and dependency check.
async function afterRig(name: string, after: string[], check: Pick<CheckRecord, 'codex' | 'output'>, overrides: Partial<PlanRevisionOptions> = {}): Promise<AfterRig> {
  const dir = join(temp, name);
  const [work, state, config] = [join(dir, 'work'), join(dir, 'state'), join(dir, 'config')];
  const file = join(work, TASK_DIR, 'R-1.md');
  const task = TASK.replace('base: main\r\n', `base: main\r\nlands_after: [${after.join(', ')}]\r\n`);
  await mkdir(join(work, TASK_DIR), { recursive: true });
  await writeFile(file, task);
  execFileSync('git', ['init', '-q', work]);
  await saveRegistry({ workspaces: { app: { read_checkout: work } } }, config);
  const resolve = async (): Promise<Workspace> => ({ name: 'app', readCheckout: work, workCheckout: work, planRevision: { rounds: 2, forceMajors: false } });
  const jobs = new JobStore(state);
  const at = '2026-12-13T09:00:00.000Z';
  const put = (ticket: string, jobState: JobState, extra: Partial<Job> = {}): Promise<void> => jobs.write({
    workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: jobState, iteration: 0, session_id: null, mr: null, created_at: at, updated_at: at, ...extra,
  });
  const store = new QueueStore(state, 1);
  await store.write({ ...(await store.read()), entries: [{ workspace: 'app', ticket: 'R-1', queued_at: '2026-12-13T10:00:00.000Z' }] });
  const checks = new TaskChecks({ stateDir: state, resolve } as unknown as TaskChecksOptions);
  const { codex: _codex, ...rest } = record();
  await checks.store.write({ ...rest, ...check, sha256: taskSha256(task) });
  const [asked, fetches]: [string[], string[]] = [[], []];
  const execution = { start: async () => assert.fail('no job starts'), fetchBase: async (_workspace: string, base: string) => void fetches.push(base), limitReset: async () => 'resumed' } as unknown as Execution;
  const setup = new Setup({ configDir: config, jobs, exclusive: async () => assert.fail('nothing is changed') });
  // As in sf serve: the revision's own plan check holds the entry, so that the queue never starts the job.
  const queue: RunQueue = new RunQueue(store, execution, setup, jobs, { resolve, planCheck: (workspace, ticket, entry, reads) => revisions.planCheck(workspace, ticket, entry, reads) });
  let end: () => void = () => undefined;
  let revised = 0;
  const revisions: PlanRevisions = new PlanRevisions({
    stateDir: state, enabled: true, resolve, queue, checks, jobs, history: new TicketHistory(state), entries: async () => (await store.read()).entries,
    auto: () => ({ isPending: () => false, trigger: (_workspace, _ticket, reason) => void asked.push(String(reason)) }),
    codex: { gate: { on: true, codexPath: '/bin/codex' } as CodexCheckSettings['gate'], model: 'gpt-x', timeoutMs: 1_000, maxTokens: 1_000 },
    revise: (target) => new Promise((settled) => {
      revised += 1;
      end = () => settled({ ok: true, task: `${target.task}Revised.\r\n`, tokens });
    }),
    sandboxMissing: () => undefined,
    questions: { ask: async () => assert.fail('nothing is asked'), answer: async () => undefined, recover: async () => undefined }, ...overrides,
  });
  return {
    revisions, store, checks, task, put, asked, fetches, text: () => readFile(file, 'utf8'), revised: () => revised, end: () => end(),
    watched: async () => (await store.read()).entries[0]!.revision?.recheck_after.map((ref) => ref.ticket),
    close: () => {
      revisions.close();
      queue.close();
      end();
    },
  };
}

const R1 = { workspace: 'app', ticket: 'R-1' };
const MAJORS: Pick<CheckRecord, 'output'> = { output: record().output };
const BLOCKER: Pick<CheckRecord, 'output'> = { output: { paraphrase: 'p', files: [], verdict: 'not_ready', findings: [finding('blocker')] } };
const MERGED: Partial<Job> = { mr: { host: 'github', number: 7, url: 'https://example.test/pr/7', state: 'merged' } };

test('a revision does not wait for a lands_after ticket that completed without a change: it starts after it, and one under way when the ticket completes is applied; nothing is watched or fetched', async () => {
  for (const before of ['completed', 'running_step'] as const) {
    const rig = await afterRig(`completed-${before}`, ['D-1'], MAJORS);
    try {
      await rig.put('D-1', before);
      await rig.revisions.wake();
      assert.deepEqual([rig.revised(), rig.revisions.running], [1, true], before);
      await rig.put('D-1', 'completed');
      rig.end();
      await rig.revisions.idle();
      const revisedText = `${rig.task}Revised.\r\n`;
      assert.deepEqual([await rig.text(), await rig.watched(), rig.fetches], [revisedText, [], []], before);
      assert.deepEqual((await rig.revisions.files.attempts(R1)).map((attempt) => [attempt.error, attempt.saved_sha256]), [[null, taskSha256(revisedText)]], before);
      assert.equal((await rig.revisions.files.boundary(R1))?.reason, 'after_revision', before);
    } finally {
      rig.close();
    }
  }
});

test('a kept watch ends without a new check when its ticket completes without a change, and the revision goes on; a watched ticket beside it that lands still asks for its check, after it or in the same look', async () => {
  // The plan has a blocker, so it waits for the running tickets and watches both.
  const alone = await afterRig('watch-completed', ['D-1'], BLOCKER);
  try {
    await alone.put('D-1', 'running_step');
    await alone.revisions.wake();
    assert.deepEqual([await alone.watched(), alone.revised()], [['D-1'], 0]);
    await alone.put('D-1', 'completed');
    await alone.revisions.wake();
    assert.deepEqual([await alone.watched(), await alone.revisions.files.boundary(R1), alone.asked, alone.fetches], [[], undefined, [], []]);
    await alone.revisions.wake();
    assert.deepEqual([alone.revised(), alone.revisions.running, alone.asked], [1, true, []]);
  } finally {
    alone.close();
  }

  for (const together of [false, true]) {
    const both = await afterRig(`watch-both-${together}`, ['D-1', 'D-2'], BLOCKER);
    try {
      await both.put('D-1', 'running_step');
      await both.put('D-2', 'working');
      await both.revisions.wake();
      assert.deepEqual(await both.watched(), ['D-1', 'D-2']);
      await both.put('D-1', 'completed');
      if (!together) {
        await both.revisions.wake();
        await both.revisions.wake();
        assert.deepEqual([await both.watched(), await both.revisions.files.boundary(R1), both.asked, both.revised()], [['D-2'], undefined, [], 0]);
      }
      await both.put('D-2', 'pushed', MERGED);
      await both.revisions.wake();
      assert.deepEqual([await both.watched(), (await both.revisions.files.boundary(R1))?.reason, both.asked, both.revised()], [[], 'after_landing', ['after_landing'], 0], String(together));
    } finally {
      both.close();
    }
  }
});

test('a targeted revision through Codex\'s run and the real coordinator: its edit is saved and its blocker waits for the user; a stop between the ask and its saved number recovers the one question; the user\'s answer releases nothing and nothing is asked again; a ready check ends the wait', async () => {
  const codex = await rig('targeted-coordinator-codex');
  const dir = join(temp, 'targeted-coordinator');
  const [state, config] = [join(dir, 'state'), join(dir, 'config')];
  const coordinator = coordinatorQuestions(state, config);
  const both: Pick<CheckRecord, 'output'> = { output: { paraphrase: 'p', files: [], verdict: 'not_ready', findings: [finding('major', '# R-1', 'Which README.'), finding('blocker', 'the title', 'It names nothing.')] } };
  const checked: string[] = [];
  const overrides: Partial<PlanRevisionOptions> = {
    gate: async () => ({ kind: 'on', policy: { ...DEFAULT_TASK_CHECK_POLICY, revisionPatch: { targeted: true } } }),
    revise: (target, _settings, signal) => runRevision({ ...codex.run, ...target, signal }, codex.settings, { findBwrap: bwrap, runCodex: fakeCodex(codex, () => answered({
      edits: [{ findings: [1], old: 'Change the README.', new: 'Change README.md.' }], scope_add: [], scope_remove: [],
      answers: [{ finding: 1, result: 'fixed', reason: 'There is one README.', line: null }, { finding: 2, result: 'waits', reason: 'Only you name the ticket.', line: 'title: Revise me' }],
    })) }),
    auto: () => ({ isPending: () => false, trigger: (_workspace, _ticket, reason) => void checked.push(String(reason)) }),
  };
  // The service stops right after the coordinator took the question.
  const first = await afterRig('targeted-coordinator', ['D-1'], both, {
    ...overrides, questions: { ...coordinator, ask: async (text, at, about) => {
      await coordinator.ask(text, at, about);
      first.revisions.close();
      throw new Error('stopped');
    } },
  });
  const services = [first];
  try {
    await new TicketHistory(state).append('app', 'R-1', { kind: 'written', by: 'context_owner', sha256: taskSha256(first.task) });
    await first.put('D-1', 'completed');
    await first.revisions.wake();
    await first.revisions.idle();
    const saved = first.task.replace('Change the README.', 'Change README.md.');
    assert.deepEqual([await first.text(), codex.calls.length, codex.removed()], [saved, 1, 1]);
    assert.match(codex.calls[0]!.prompt, /^1\. \[major\] \[decision\] # R-1: Which README\..*\n2\. \[blocker\] /m);
    const open = async (): Promise<string[]> => (await readCoordinator(state)).questions.map((entry) => entry.text);
    const question = 'app/R-1: 1 finding of the plan check needs a decision of yours. Change the plan, or start it anyway; an answer alone does not move it.\n'
      + '- [blocker] the title: It names nothing. The line "title: Revise me" would have to change. Why: Only you name the ticket.';
    assert.deepEqual([await open(), (await first.revisions.files.question(R1))?.id, (await first.store.read()).entries[0]!.revision?.asked_text_sha256], [[question], null, undefined]);
    // The next services: over the same state, each with the coordinator as it is.
    const next = async (): Promise<AfterRig> => {
      const { entries } = await first.store.read();
      const again = await afterRig('targeted-coordinator', ['D-1'], both, { ...overrides, questions: coordinator });
      await writeFile(join(dir, 'work', TASK_DIR, 'R-1.md'), saved);
      await again.store.write({ ...(await again.store.read()), entries });
      services.push(again);
      await again.revisions.wake();
      await again.revisions.idle();
      return again;
    };
    const row = async (service: AfterRig): Promise<string> => revisionReason((await service.revisions.planCheck('app', 'R-1', (await service.store.read()).entries[0]!)).revision!);
    const second = await next();
    const id = (await second.revisions.files.question(R1))!.id!;
    assert.deepEqual([await open(), (await readCoordinator(state)).questions[0]!.id, (await second.store.read()).entries[0]!.revision?.asked_text_sha256], [[question], id, taskSha256(saved)]);
    await answerQuestion(state, id);
    await second.revisions.wake();
    const third = await next();
    assert.deepEqual([await open(), codex.calls.length, checked, await row(third)], [[], 1, [], 'plan needs you: [blocker] the title: the line "title: Revise me" would have to change: Only you name the ticket.']);
    // A ready full check of the text after the note.
    const { codex: _codex, ...rest } = record();
    await third.checks.store.write({ ...rest, sha256: taskSha256(saved), mode: 'full', started_at: new Date(Date.now() + 1_000).toISOString(), output: { paraphrase: 'p', files: [], verdict: 'ready', findings: [] } });
    await third.revisions.wake();
    assert.deepEqual([await third.revisions.files.boundary(R1), await third.revisions.files.question(R1), await open(), checked], [undefined, undefined, [], []]);
  } finally {
    services.forEach((service) => service.close());
  }
});

test('a changed scope: from the check to the saved Task, over the settings files: the sensitive patterns are those of the workspace\'s default workflow, also for a Task whose own workflow sets others, and the factory\'s own list counts only where the default sets none', async () => {
  const { SF_CONFIG_DIR } = process.env;
  const cases: Array<[setting: string, path: string, saves: boolean]> = [
    ['reviews: {sensitive_paths: ["conf/**"]}', 'conf/app.yml', false],
    // Sensitive for the Task's own workflow alone, and for the factory's own list alone.
    ['reviews: {sensitive_paths: ["conf/**"]}', 'lib/x.ts', true],
    ['reviews: {sensitive_paths: ["conf/**"]}', 'env/y.ts', true],
    ['reviews: {sensitive_paths: []}', 'env/y.ts', true],
    ['', 'env/y.ts', false],
    ['', 'conf/app.yml', true],
  ];
  try {
    for (const [index, [setting, path, saves]] of cases.entries()) {
      const name = `scope-sensitive-${index}`;
      const [work, config, state] = ['work', 'config', 'state'].map((part) => join(temp, name, part)) as [string, string, string];
      process.env.SF_CONFIG_DIR = config;
      const codex = await rig(`${name}-codex`);
      const service = await afterRig(name, [], MAJORS, {
        gate: gateReader(config),
        codex: { ...codex.settings, sensitivePaths: ['env/**'] },
        revise: (target, settings, signal) => runRevision({
          ...target, stateDir: state, worktreeRoot: join(temp, name, 'worktrees'), configDir: config, sandbox: true, signal, prepare: () => prepareRevision(target),
        }, settings, { findBwrap: bwrap, runCodex: fakeCodex(codex, () => answered({ edits: [], scope_add: [{ findings: [1], path }], scope_remove: [], answers: [{ finding: 1, result: 'fixed', reason: 'It is needed.', line: null }] })) }),
      });
      try {
        await mkdir(join(config, 'workflows', 'app'), { recursive: true });
        await writeFile(join(config, 'workflows', 'app.yaml'), `schema_version: 1\nextends: classic\n${setting}\nplanning: {plan_revision: {targeted: true}}\n`);
        await writeFile(join(config, 'workflows', 'app', 'strict.yaml'), 'schema_version: 1\nextends: classic\nreviews: {sensitive_paths: ["lib/**"]}\n');
        for (const file of ['conf/app.yml', 'lib/x.ts', 'env/y.ts']) {
          await mkdir(join(work, dirname(file)), { recursive: true });
          await writeFile(join(work, file), 'x\n');
        }
        const git = (...args: string[]): string => execFileSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).trim();
        git('add', 'conf', 'lib', 'env');
        git('commit', '-q', '-m', 'initial');
        const task = TASK.replace('base: main\r\n', 'base: main\r\nworkflow: strict\r\nscope: [README.md]\r\n');
        assert.deepEqual((await loadWorkflow('app', config, taskWorkflow(task, 'R-1.md'))).workflow.reviews?.sensitive_paths, ['lib/**']);
        await writeFile(join(work, TASK_DIR, 'R-1.md'), task);
        await new TicketHistory(state).append('app', 'R-1', { kind: 'written', by: 'context_owner', sha256: taskSha256(task) });
        const { codex: _codex, ...rest } = record();
        const sha256 = await currentCheckSha256({ name: 'app', readCheckout: work, workCheckout: work }, 'R-1', task);
        await service.checks.store.write({ ...rest, sha256, commit: git('rev-parse', 'HEAD'), output: { paraphrase: 'p', files: [], verdict: 'not_ready', findings: [finding('major', 'scope:', `${path} is missing.`, 'missing')] } });
        await service.revisions.wake();
        await service.revisions.idle();
        const [attempt] = await service.revisions.files.attempts(R1);
        const what = `${setting}: ${path}`;
        assert.deepEqual([await service.text(), attempt!.error], saves ? [task.replace('[README.md]', `[README.md, ${path}]`), null]
          : [task, `The revision's answer cannot be used: ${path} is a sensitive file that neither scope: nor may_touch: covers.`], what);
        const prompt = codex.calls[0]!.prompt;
        assert.deepEqual(['conf/**', 'lib/**', 'env/**'].map((pattern) => prompt.includes(`\`${pattern}\``)), [setting.includes('conf'), false, setting === ''], what);
      } finally {
        service.close();
      }
    }
  } finally {
    if (SF_CONFIG_DIR === undefined) {
      delete process.env.SF_CONFIG_DIR;
    } else {
      process.env.SF_CONFIG_DIR = SF_CONFIG_DIR;
    }
  }
});

test('runRevision cancelled while Git says what an added path is: cancelled with its tokens, and the checkout goes', async () => {
  const controller = new AbortController();
  const task = TASK.replace('base: main\r\n', 'base: main\r\nscope: [README.md]\r\n');
  const r = await rig('cancel-scope', { task, targeted: true, lastWord: 'planner', signal: controller.signal, findings: [{ ...finding('major', 'scope:', 'src/b.ts is missing.', 'missing'), checkers: ['claude'] }] });
  const outcome = await runRevision(r.run, r.settings, { findBwrap: bwrap, runCodex: fakeCodex(r, () => {
    setImmediate(() => controller.abort());
    return answered({ edits: [], scope_add: [{ findings: [1], path: 'src/b.ts' }], scope_remove: [], answers: [{ finding: 1, result: 'fixed', reason: 'It is needed.', line: null }] });
  }) });
  assert.deepEqual([outcome, r.removed()], [{ ok: false, kind: 'cancelled', error: 'The plan revision was cancelled.', tokens }, 1]);
});

test('the coordinator question: <ws>/<ticket> first, why and the remaining findings, cut to MAX_QUESTION_CHARS; ask, recover by attribution and time (open or answered) and answer through the coordinator', async () => {
  const findings = revisionFindings(record());
  const blockers = revisionQuestion('app', 'R-1', { kind: 'blockers', rounds: 2, findings });
  assert.ok(blockers.startsWith('app/R-1: the plan still has 1 blocker left after 2 revisions.'), blockers);
  assert.ok(blockers.includes('- [blocker] ## A: Same.') && blockers.includes('- [major] ## B: Codex only.') && !blockers.includes('[nit]'), blockers);
  assert.ok(revisionQuestion('app', 'R-1', { kind: 'majors', rounds: 1, findings }).startsWith('app/R-1: the plan still has 1 major left after 1 revision, and force_majors is off. What should the plan say?'));
  assert.ok(revisionQuestion('app', 'R-1', { kind: 'approved', findings }).startsWith('app/R-1: you approved this plan'));
  assert.equal(revisionQuestion('app', 'R-1', { kind: 'failed', error: 'Codex timed out.' }), 'app/R-1: two plan revisions failed; the last: Codex timed out.. Revise the plan by hand, or fix the cause and edit it to try again.');
  assert.ok(revisionQuestion('app', 'R-1', { kind: 'sandbox', detail: 'SF_SANDBOX is off.' }).startsWith('app/R-1: plan revision needs the sandbox: SF_SANDBOX is off.'));
  const long = revisionQuestion('app', 'R-1', { kind: 'blockers', rounds: 2, findings: Array.from({ length: 60 }, (_, index) => ({ ...findings[0]!, problem: `Problem ${index} 😀.` })) });
  assert.equal([...long].length, MAX_QUESTION_CHARS);
  assert.ok(long.endsWith('…'));
  assert.equal(capQuestion('  short  '), 'short');
  // Through the coordinator of a state directory, with a registered workspace.
  const state = join(temp, 'questions-state');
  const config = join(temp, 'questions-config');
  await mkdir(config, { recursive: true });
  await mkdir(state, { recursive: true });
  await writeFile(join(config, 'workspaces.json'), JSON.stringify({ workspaces: { app: { read_checkout: temp } } }));
  const questions = coordinatorQuestions(state, config);
  const at = new Date('2026-12-13T10:00:00.000Z');
  const about = { workspace: 'app', ticket: 'R-1' };
  const id = await questions.ask(blockers, at, about);
  assert.deepEqual((await readCoordinator(state)).questions.map((entry) => [entry.id, entry.workspace, entry.ticket, entry.at]), [[id, 'app', 'R-1', at.toISOString()]]);
  assert.equal(await questions.recover(about, at.toISOString()), id);
  assert.equal(await questions.recover(about, '2026-12-13T10:00:01.000Z'), undefined);
  assert.equal(await questions.recover({ workspace: 'app', ticket: 'R-2' }, at.toISOString()), undefined);
  await answerQuestion(state, id);
  // Answered: the receipt still recovers it, and answering it again counts as answered.
  assert.equal(await questions.recover(about, at.toISOString()), id);
  await questions.answer(id);
  // A refusal of the ask is thrown as it is (the service logs it and asks again later).
  for (let index = 0; index < 10; index += 1) {
    await askQuestion(state, `filler ${index}`);
  }
  await assert.rejects(questions.ask(blockers, at, about), (error: unknown) => error instanceof FactoryError && error.code === 'too_many_questions');
});
