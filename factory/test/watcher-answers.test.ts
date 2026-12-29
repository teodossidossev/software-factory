// The user's answers to the proposals of the watcher (src/watcher-answers.ts, and what is open in
// src/watcher-proposals.ts), from files written by hand: which answer is taken and which changes nothing, two
// at the same time, the limit, a file that is missing, cut or cannot be written, and what a renewal brings
// back. What a renewal does with them is in watcher-proposals.test.ts.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { type FactoryError } from '../src/errors.js';
import { JobStore } from '../src/jobs.js';
import { ANSWERS_FILE, MAX_ANSWERS, type Proposal, readAnswers } from '../src/watcher-answers.js';
import { answerProposal, PROPOSALS_FILE, shownProposals, type ShownProposals } from '../src/watcher-proposals.js';
import { temp } from './support/harness.js';

const RUN = '2026-12-10T10:00:00.000Z';
const claim = (text: string, extra: Partial<Proposal['proof'][number]> = {}): Proposal['proof'][number] => ({
  workspace: 'app', ticket: 'T-1', title: 'The title', run: RUN, kind: 'other', guess: false, text, quote: `Quote of ${text}`, round: 2, at: null, ...extra,
});
const proposal = (title: string, ...proof: Proposal['proof']): Proposal => ({
  title, change: `Change of ${title}.`, where: 'ticket', workspace: 'app', place: null, usd: 1, complete: true, waited_ms: 0, last_seen: RUN, proof: proof.length === 0 ? [claim(title)] : proof,
});
// Made here again, so that another way to make it, which would lose the saved answers, is seen.
const idOf = (one: Proposal): string => createHash('sha256').update(JSON.stringify(one)).digest('hex').slice(0, 16);
const GONE = { code: 'proposal_gone', message: 'This proposal was renewed. Read the page again for the current ones.' };
const UNREADABLE = { code: 'proposals_unreadable', message: 'The proposals could not be read.' };
const refusal = ({ code, message }: { code: string; message: string }) => (error: unknown): boolean => {
  assert.deepEqual([(error as FactoryError).code, (error as FactoryError).message], [code, message]);
  return true;
};

interface Place {
  state: string;
  renew(...proposals: Proposal[]): Promise<void>;
  no(one: Proposal): Promise<unknown>;
  yes(one: Proposal, ticket?: string): Promise<unknown>;
  shown(): Promise<ShownProposals>;
  // What the page shows: the titles of the open ones, and of the answered ones with their answers.
  lists(): Promise<[string[], string[]]>;
}

async function place(name: string, ...proposals: Proposal[]): Promise<Place> {
  const state = join(temp, `answers-${name}`, 'state');
  await mkdir(state, { recursive: true });
  const jobs = new JobStore(state);
  const here: Place = {
    state,
    renew: (...all) => writeFile(join(state, PROPOSALS_FILE), JSON.stringify({ tried_at: RUN, error: null, attempts: [], renewed_at: RUN, model: 'm', jobs: 1, cost: { usd: 1, complete: true }, proposals: all })),
    no: (one) => answerProposal(state, idOf(one), 'no'),
    yes: (one, ticket) => answerProposal(state, idOf(one), 'yes', ticket === undefined ? null : { workspace: 'app', ticket }),
    shown: async () => {
      const shown = await shownProposals(state, jobs);
      assert.ok(shown !== null && shown !== 'unreadable');
      return shown;
    },
    lists: async () => {
      const { proposals: all, answered } = await here.shown();
      return [all!.filter(({ open }) => open).map(({ title }) => title), answered.map(({ title, answer, ticket }) => `${title} ${answer}${ticket === null ? '' : ` ${ticket.ticket}`}`)];
    },
  };
  await here.renew(...proposals);
  return here;
}
const textOf = ({ state }: Place): Promise<string> => readFile(join(state, ANSWERS_FILE), 'utf8');

test('answers: the first one makes the file, with the ID, the answer, the time, the ticket and the proposal as it was; the page gets it under answered, without a second copy among the open ones', async () => {
  const [one, two] = [proposal('One', claim('One'), claim('Other')), proposal('Two')];
  const here = await place('first', one, two);
  assert.deepEqual([await readAnswers(here.state), await here.lists()], [[], [['One', 'Two'], []]]);
  const before = Date.now();
  assert.deepEqual(await here.no(one), { answer: 'no' });
  const { answers } = JSON.parse(await textOf(here)) as { answers: Array<Record<string, unknown>> };
  assert.deepEqual(answers, [{ id: idOf(one), answer: 'no', at: answers[0]!.at, ticket: null, proposal: one }]);
  assert.ok(Date.parse(String(answers[0]!.at)) >= before);
  assert.deepEqual(await here.lists(), [['Two'], ['One no']]);
  const shown = await here.shown();
  assert.deepEqual(shown.proposals!.map(({ id, open }) => [id, open]), [[idOf(one), false], [idOf(two), true]]);
  assert.deepEqual(shown.answered[0], { ...one, id: idOf(one), proof: one.proof.map((each) => ({ ...each, standing: 'gone' })), answer: 'no', at: answers[0]!.at, ticket: null });
});

test('answers: a no can become a yes, which stands first then; a yes never changes, and no other answer changes anything or is an error', async () => {
  const [one, two] = [proposal('One'), proposal('Two')];
  const here = await place('order', one, two);
  await here.no(one);
  await here.no(two);
  let before = await textOf(here);
  assert.deepEqual([await here.no(one), await textOf(here)], [{ answer: 'no' }, before]);
  assert.deepEqual(await here.yes(one, 'T-5'), { answer: 'yes' });
  assert.deepEqual(await here.lists(), [[], ['One yes T-5', 'Two no']]);
  before = await textOf(here);
  // The second ticket from the same proposal, a yes by hand and a no.
  assert.deepEqual([await here.yes(one, 'T-6'), await here.yes(one), await here.no(one), await textOf(here)], [{ answer: 'yes' }, { answer: 'yes' }, { answer: 'yes' }, before]);
});

test('answers: the ticket of a yes says whether it has a current job, only an archived one, or none', async () => {
  const [one, two, three] = [proposal('One'), proposal('Two'), proposal('Three')];
  const here = await place('standing', one, two, three);
  const jobs = new JobStore(here.state);
  const put = (ticket: string, created: string): Promise<void> => jobs.write({
    workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'pushed', iteration: 1, session_id: null, mr: null, created_at: created, updated_at: created,
  });
  await put('T-5', RUN);
  await jobs.archive('app', 'T-5');
  await put('T-5', '2026-12-11T10:00:00.000Z');
  await put('T-6', RUN);
  await jobs.archive('app', 'T-6');
  await here.yes(one, 'T-5');
  await here.yes(two, 'T-6');
  await here.yes(three, 'T-7');
  assert.deepEqual((await here.shown()).answered.map(({ ticket }) => ticket), [
    { workspace: 'app', ticket: 'T-7', standing: 'gone' }, { workspace: 'app', ticket: 'T-6', standing: 'archived' }, { workspace: 'app', ticket: 'T-5', standing: 'current' },
  ]);
});

test('answers: an ID that is neither open nor answered is refused, also that of a proposal that was renewed and of one that is not open because of another one; after a renewal the yes on an answered no is taken', async () => {
  const one = proposal('One', claim('Shared'));
  const here = await place('gone', one);
  await assert.rejects(here.no(proposal('Nobody')), refusal(GONE));
  await assert.rejects(readFile(join(here.state, ANSWERS_FILE)), { code: 'ENOENT' });
  await here.no(one);
  // The same claims under another title, one with a new claim beside an old one, and one with other claims.
  const [back, mixed, other] = [proposal('Back', claim('Shared')), proposal('Mixed', claim('New'), claim('Shared')), proposal('Other')];
  await here.renew(back, mixed, other);
  assert.deepEqual(await here.lists(), [['Other'], ['One no']]);
  const before = await textOf(here);
  for (const closed of [back, mixed]) {
    await assert.rejects(here.yes(closed), refusal(GONE));
  }
  assert.equal(await textOf(here), before);
  await here.renew(other);
  assert.deepEqual([await here.yes(one, 'T-5'), await here.lists()], [{ answer: 'yes' }, [['Other'], ['One yes T-5']]]);
});

test('answers: two claims are the same by their workspace, ticket, run, kind, text and quote; the round, the time, the guess and the title of the ticket do not count', async () => {
  const one = proposal('One', claim('Shared'));
  const here = await place('same', one);
  await here.no(one);
  const variants: Array<[string, Partial<Proposal['proof'][number]>]> = [
    ['round', { round: 5 }], ['time', { at: RUN }], ['guess', { guess: true }], ['title', { title: null }],
    ['workspace', { workspace: 'web' }], ['ticket', { ticket: 'T-2' }], ['run', { run: '2026-12-11T10:00:00.000Z' }], ['kind', { kind: 'new_request' }], ['text', { text: 'Shared.' }], ['quote', { quote: 'Another.' }],
  ];
  await here.renew(...variants.map(([name, extra]) => proposal(name, claim('Shared', extra))));
  assert.deepEqual((await here.lists())[0], ['workspace', 'ticket', 'run', 'kind', 'text', 'quote']);
});

test('answers: two at the same time are both saved, also when one that is refused stands between them; the 101st drops the oldest', async () => {
  const many = Array.from({ length: MAX_ANSWERS + 1 }, (_, index) => proposal(`P-${index}`));
  const here = await place('many', ...many);
  const ends = await Promise.allSettled([here.no(many[0]!), here.no(proposal('Nobody')), here.yes(many[1]!)]);
  assert.deepEqual([ends.map(({ status }) => status), (await here.lists())[1]], [['fulfilled', 'rejected', 'fulfilled'], ['P-1 yes', 'P-0 no']]);
  await Promise.all(many.slice(2).map((one) => here.no(one)));
  const answers = await readAnswers(here.state);
  assert.ok(answers !== 'unreadable');
  assert.deepEqual([MAX_ANSWERS, answers.length, answers[0]!.proposal.title, answers.at(-1)!.proposal.title], [100, 100, 'P-100', 'P-1']);
  assert.deepEqual((await here.lists())[0], ['P-0']);
});

test('answers: with a file of them that is cut or has a wrong value, or with proposals that cannot be read, the page gets "unreadable", an answer is refused and the file stays as it is', async () => {
  const one = proposal('One');
  const here = await place('cut', one);
  await here.no(one);
  const good = JSON.parse(await textOf(here)) as { answers: Array<Record<string, unknown>> };
  const jobs = new JobStore(here.state);
  const wrong = [{ id: 'X'.repeat(16) }, { answer: 'maybe' }, { at: '2026-02-30T10:00:00.000Z' }, { ticket: 'T-1' }, { ticket: { workspace: 'app', ticket: 'T-1' } }, { proposal: null }, { proposal: { ...one, proof: [] } }];
  for (const text of ['', '{"answers": [', 'null', '[]', '{}', ...wrong.map((extra) => JSON.stringify({ answers: [{ ...good.answers[0], ...extra }] }))]) {
    await writeFile(join(here.state, ANSWERS_FILE), text);
    assert.deepEqual([await readAnswers(here.state), await shownProposals(here.state, jobs)], ['unreadable', 'unreadable'], text);
    await assert.rejects(here.yes(one), refusal(UNREADABLE), text);
    assert.equal(await textOf(here), text);
  }
  await writeFile(join(here.state, ANSWERS_FILE), JSON.stringify(good));
  await writeFile(join(here.state, PROPOSALS_FILE), '{"tried_at": ');
  // Also an answered one: the page shows neither list.
  await assert.rejects(here.yes(one), refusal(UNREADABLE));
  assert.equal(await textOf(here), JSON.stringify(good));
});

test('answers: one that cannot be written fails and leaves the proposal open, and the next one is saved', async () => {
  const one = proposal('One');
  const here = await place('unwritable', one);
  await chmod(here.state, 0o500);
  try {
    await assert.rejects(here.no(one), { code: 'EACCES' });
  } finally {
    await chmod(here.state, 0o700);
  }
  assert.deepEqual(await here.lists(), [['One'], []]);
  await here.no(one);
  assert.deepEqual(await here.lists(), [[], ['One no']]);
});
