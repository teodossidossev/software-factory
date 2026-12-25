// The Implementer's question before any change: the MR step stops with implementer_question when
// the reviewed change is empty and the iteration's Report asks something; otherwise it goes on as
// before. End to end with the fake Claude, and the decision's text rules alone. A stop is recorded
// as an Implementer question (src/implementer-results.ts) with the committed stop's time and the
// record the asking Report saved, null for a Report saved without one.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { type ImplementerResult, parseImplementerResult } from '../src/implementer-results.js';
import { JobStore } from '../src/jobs.js';
import { IMPLEMENTER_QUESTION, MAX_QUESTION_CHARS, openQuestions, questionMessage } from '../src/question-stop.js';
import { canonicalStop, STOPS } from '../src/stops.js';
import { call, newEnv, newRepo, putTask, runCli, script, serve, stop, waitFor, wholeFlow } from './support/harness.js';

wholeFlow();

function mrText(header: string): string {
  return [
    header, '',
    '## What', 'Changes the README.', '## Why', 'The ticket asks for it.', '', 'Readers need the new line.', '## How', 'One line.', '## Why the change', 'Readers need it.',
    '## Special things to note', '- None.', '## Change outline', '- a.txt', '## Testing', 'npm test: passed', '## Screenshots', 'N/A',
    '## Checklist', '- [x] Branch name', '- [x] Target branch', '',
  ].join('\n');
}

// The Implementer records of a job directory in attempt order, each with its reference.
async function records(dir: string): Promise<Array<ImplementerResult & { ref: { path: string; sha256: string } }>> {
  const names = (await readdir(dir)).filter((name) => /^implementer\.result-.+\.json$/.test(name)).sort();
  return Promise.all(names.map(async (name) => {
    const bytes = await readFile(join(dir, name));
    const parsed = parseImplementerResult(JSON.parse(bytes.toString('utf8')));
    assert.ok(parsed !== undefined, name);
    return { ...parsed, ref: { path: name, sha256: createHash('sha256').update(bytes).digest('hex') } };
  }));
}
const questionsOf = async (dir: string): Promise<ImplementerResult[]> => (await records(dir)).filter((made) => made.implementer.kind === 'question');
// The question's record once it is there: the factory writes it after the stop. After 20 s, undefined.
async function questionOf(dir: string): Promise<ImplementerResult | undefined> {
  for (const deadline = Date.now() + 20_000; ;) {
    const [made] = await questionsOf(dir);
    if (made !== undefined || Date.now() >= deadline) {
      return made;
    }
    await new Promise((done) => setTimeout(done, 50));
  }
}

const report = (ticket: string, done: string, questions: string): string =>
  `# Report: ${ticket}, iteration 1\n\n## Done\n\n${done}\n\n## Checks\n\nNot run.\n\n## Open questions\n\n${questions}\n`;

test('openQuestions: the section with whitespace collapsed; none for a missing or empty section or "None." in any case, with or without its dot', () => {
  assert.equal(openQuestions(report('T-1', 'Nothing.', 'Is branch X\n  acceptable?\n\n- And Y?')), 'Is branch X acceptable? - And Y?');
  for (const none of ['None.', 'none', 'NONE.', '  None.  ', '']) {
    assert.equal(openQuestions(report('T-1', 'Nothing.', none)), undefined, JSON.stringify(none));
  }
  assert.equal(openQuestions('# Report: T-1, iteration 1\n\n## Done\n\nNothing.\n'), undefined);
  assert.equal(openQuestions(undefined), undefined);
  // "None" with more after it is a question.
  assert.equal(openQuestions(report('T-1', 'Nothing.', 'None of the branches fits: which one?')), 'None of the branches fits: which one?');
});

test('questionMessage: the questions as they are up to 400 characters; a longer text cut to 399 and "…", never inside a surrogate pair', () => {
  const prefix = 'The Implementer changed nothing and asks: ';
  assert.equal(questionMessage('Is branch X acceptable?'), `${prefix}Is branch X acceptable?`);
  const exact = 'q'.repeat(MAX_QUESTION_CHARS);
  assert.equal(questionMessage(exact), `${prefix}${exact}`);
  const cut = questionMessage(`${'a'.repeat(MAX_QUESTION_CHARS)}b`);
  assert.equal(cut, `${prefix}${'a'.repeat(MAX_QUESTION_CHARS - 1)}…`);
  assert.equal(cut.length - prefix.length, MAX_QUESTION_CHARS);
  // A character outside the BMP across the cut (UTF-16 units 398 and 399) is dropped whole, never halved.
  const astral = questionMessage(`${'a'.repeat(MAX_QUESTION_CHARS - 2)}😀${'b'.repeat(10)}`);
  assert.equal(astral, `${prefix}${'a'.repeat(MAX_QUESTION_CHARS - 2)}…`);
  assert.ok(astral.length - prefix.length <= MAX_QUESTION_CHARS);
  // One that ends just before the cut stays whole.
  const kept = questionMessage(`${'a'.repeat(MAX_QUESTION_CHARS - 3)}😀${'b'.repeat(10)}`);
  assert.equal(kept, `${prefix}${'a'.repeat(MAX_QUESTION_CHARS - 3)}😀…`);
  assert.equal(kept.length - prefix.length, MAX_QUESTION_CHARS);
});

test('implementer_question is a decision with Send and Abort; its code is its own row', () => {
  assert.equal(canonicalStop(IMPLEMENTER_QUESTION, 'x', new Date()), 'implementer_question');
  const row = STOPS.implementer_question;
  assert.deepEqual([row.kind, row.group, row.settle, row.aliases], ['decision', null, null, []]);
  assert.deepEqual(row.actions.map((action) => [action.id, action.precondition]), [['say', 'always'], ['abort', 'always']]);
});

test('MR step: no change and an open question stop with implementer_question before the MR text is read; a message resumes the job', async () => {
  const env = await newEnv('question');
  const repo = await newRepo(env, 'question-repo', true);
  await putTask(env, repo, 'Q-1', 'Ask first');
  const long = `Is branch X acceptable? ${'Or should it be another one, given the base? '.repeat(12)}`;
  await script(env, [
    // An ignored file is no change.
    { write: { 'run.log': 'x\n' }, text: report('Q-1', 'Nothing.', long) },
    // The MR turn writes a valid MR text: it is never read.
    { write: { '.software-factory/Q-1.mr.md': mrText('feat(Q-1): Ask first') }, text: 'prepared' },
    { write: { 'a.txt': 'a\n' }, text: 'iteration 2' },
  ]);
  const served = await serve(env);
  await call(served, 'start', { workspace: 'app', ticket: 'Q-1' });
  await waitFor(served, 'Q-1', 'awaiting_review', 1);
  // A Report saved without its record (an older meta.json): the question's source is null.
  const jobs = new JobStore(env.state);
  const metaPath = join(jobs.iterationDir('app', 'Q-1', 1), 'meta.json');
  const { implementer_result: saved, ...legacy } = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>;
  assert.ok(saved !== undefined);
  await writeFile(metaPath, `${JSON.stringify(legacy, null, 2)}\n`);
  assert.equal((await call(served, 'mark_clean', { workspace: 'app', ticket: 'Q-1' })).state, 'preparing_mr');
  const stopped = await waitFor(served, 'Q-1', 'needs_human');
  assert.equal(stopped.error.code, 'implementer_question');
  const legacyQuestion = await questionOf(jobs.dir('app', 'Q-1'));
  assert.deepEqual([legacyQuestion?.iteration, legacyQuestion?.implementer.source_result], [1, null]);
  const questions = long.replace(/\s+/g, ' ').trim();
  assert.equal(stopped.error.message, `The Implementer changed nothing and asks: ${questions.slice(0, 399)}…`);
  // No question text in the record.
  assert.equal(JSON.stringify(legacyQuestion).includes('branch X'), false);
  // The MR text was never read into the job, and nothing was committed.
  assert.equal(await jobs.readMrText('app', 'Q-1'), undefined);
  assert.equal((await jobs.read('app', 'Q-1'))!.prepared_commit, null);
  // Send a message: the job goes on with a new iteration.
  assert.equal((await runCli(env, ['say', 'app', 'Q-1', 'Branch X is fine, go on.'])).code, 0);
  await waitFor(served, 'Q-1', 'awaiting_review', 2);
  await stop(served);
});

test('a Say that answers the stop carries its state change\'s time and iteration (question_stop); a later Say in another state carries none', async () => {
  const env = await newEnv('question-link');
  const repo = await newRepo(env, 'question-link-repo', true);
  await putTask(env, repo, 'Q-4', 'Ask, then go on');
  await script(env, [
    { text: report('Q-4', 'Nothing.', 'Which branch?') },
    { write: { '.software-factory/Q-4.mr.md': mrText('feat(Q-4): Ask, then go on') }, text: 'prepared' },
    { write: { 'a.txt': 'a\n' }, text: 'iteration 2' },
    { write: { '.software-factory/Q-4.mr.md': mrText('feat(Q-4): Ask, then go on') }, text: 'prepared' },
    { write: { 'b.txt': 'b\n' }, text: 'iteration 3' },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'Q-4' });
    await waitFor(served, 'Q-4', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'Q-4' });
    const stopped = await waitFor(served, 'Q-4', 'needs_human');
    assert.equal(stopped.error.code, 'implementer_question');
    assert.equal((await runCli(env, ['say', 'app', 'Q-4', 'Branch X.'])).code, 0);
    await waitFor(served, 'Q-4', 'awaiting_review', 2);
    // At ready_for_human_review: an ordinary Say.
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'Q-4' });
    await waitFor(served, 'Q-4', 'ready_for_human_review', 2);
    assert.equal((await runCli(env, ['say', 'app', 'Q-4', 'One more line.'])).code, 0);
    await waitFor(served, 'Q-4', 'awaiting_review', 3);
  } finally {
    await stop(served);
  }
  const jobs = new JobStore(env.state);
  const events = (await readFile(jobs.eventsPath('app', 'Q-4'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>);
  const stops = events.filter((event) => event.state?.to === 'needs_human' && event.state.error?.code === 'implementer_question');
  assert.equal(stops.length, 1);
  const says = events.filter((event) => event.type === 'user_action' && event.action === 'say');
  assert.equal(says.length, 2);
  // The stop's identity, as the job held it at the Say: the transition's own ts and iteration.
  assert.deepEqual(says[0]!.question_stop, { ts: stops[0]!.ts, iteration: stops[0]!.iteration });
  assert.equal(says[0]!.iteration, 1);
  assert.ok(Date.parse(says[0]!.ts) >= Date.parse(stops[0]!.ts));
  assert.equal('question_stop' in says[1]!, false);
  // Text-free: neither Say holds the message.
  assert.equal(JSON.stringify(says).includes('Branch X'), false);
  // The records: the asking turn (its runner ended at awaiting_review), the MR text turn (the next
  // iteration at its dequeue, as its prompt event), the question from the stop the next runner
  // committed, then the Says' turns with the MR text turn between them; one question only.
  const dir = jobs.dir('app', 'Q-4');
  const made = await records(dir);
  assert.deepEqual(made.map((record) => `${record.implementer.kind}/${record.implementer.outcome}/${record.iteration}`), [
    'implementation/done/1', 'mr_text/done/2', 'question/question/1', 'implementation/done/2', 'mr_text/done/3', 'implementation/done/3',
  ]);
  const question = made[2]!;
  assert.deepEqual(question.implementer.source_result, made[0]!.ref);
  assert.deepEqual((await jobs.readMeta('app', 'Q-4', 1)).implementer_result, made[0]!.ref);
  // The committed stop's time: its decision row's (the job's updated_at) and its event's.
  const row = (await readFile(join(dir, 'decisions.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>).find((entry) => entry.to === 'needs_human')!;
  assert.equal(question.implementer.stopped_at, row.ts);
  assert.equal(question.implementer.stopped_at, stops[0]!.ts);
  assert.ok(question.attempt.startsWith(row.ts.replace(/[-:.]/g, '')));
  assert.deepEqual([question.status, question.implementer.disposition, question.metrics.seconds, question.metrics.cost_usd], ['needs_human', 'stopped', null, null]);
  assert.deepEqual((await jobs.readMeta('app', 'Q-4', 3)).implementer_result, made[5]!.ref);
});

test('MR step: no change and "None." stops as before (mr_text_missing); a change with an open question goes on to the MR text', async () => {
  const env = await newEnv('question-none');
  const repo = await newRepo(env, 'question-none-repo', true);
  await putTask(env, repo, 'Q-2', 'Nothing asked');
  await putTask(env, repo, 'Q-3', 'Changed and asked');
  await script(env, [
    { text: report('Q-2', 'Nothing.', 'None.') },
    { text: 'no MR text' },
  ]);
  const served = await serve(env);
  await call(served, 'start', { workspace: 'app', ticket: 'Q-2' });
  await waitFor(served, 'Q-2', 'awaiting_review', 1);
  await call(served, 'mark_clean', { workspace: 'app', ticket: 'Q-2' });
  const none = await waitFor(served, 'Q-2', 'needs_human');
  assert.deepEqual([none.error.code, none.error.message], ['mr_text_missing', '.software-factory/Q-2.mr.md does not exist.']);

  await script(env, [
    { write: { 'a.txt': 'a\n' }, text: report('Q-3', 'Added a.txt.', 'Is branch X acceptable?') },
    { write: { '.software-factory/Q-3.mr.md': mrText('feat(Q-3): Changed and asked') }, text: 'prepared' },
  ]);
  await call(served, 'start', { workspace: 'app', ticket: 'Q-3' });
  await waitFor(served, 'Q-3', 'awaiting_review', 1);
  await call(served, 'mark_clean', { workspace: 'app', ticket: 'Q-3' });
  await waitFor(served, 'Q-3', 'ready_for_human_review');
  assert.notEqual((await new JobStore(env.state).read('app', 'Q-3'))!.prepared_commit, null);
  await stop(served);
  // "None." and a changed tree are no question: no question record.
  const jobs = new JobStore(env.state);
  assert.deepEqual(await questionsOf(jobs.dir('app', 'Q-2')), []);
  assert.deepEqual(await questionsOf(jobs.dir('app', 'Q-3')), []);
  assert.deepEqual((await records(jobs.dir('app', 'Q-3'))).map((record) => record.implementer.kind), ['implementation', 'mr_text']);
});
