// The user's answers to the proposals of the watcher (ADR 0008): a proposal as its two files keep it, the file
// watcher-answers.json in the state folder, the saving of an answer, and what a renewal gets of the answers.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import type { JobStore } from './jobs.js';
import type { ClaimKind } from './watcher-records.js';

export const ANSWERS_FILE = 'watcher-answers.json';
export const MAX_ANSWERS = 100;
export const PROPOSAL_ID = /^[0-9a-f]{16}$/;

// ---------- A proposal ----------

const time = z.iso.datetime();
// The kinds of watcher-records.ts, all of them by the type. That module comes by way of others to
// watcher-proposals.ts, which needs these schemas while it loads, so its values cannot be used here.
const KINDS = { new_request: 'new_request', repeated_work: 'repeated_work', refused_tool: 'refused_tool', missing_in_text: 'missing_in_text', other: 'other' } as const satisfies { [Kind in ClaimKind]: Kind };

export const proofSchema = z.object({
  workspace: z.string(),
  ticket: z.string(),
  title: z.string().nullable(),
  // created_at of the job.
  run: z.string(),
  kind: z.enum(KINDS),
  guess: z.boolean(),
  text: z.string(),
  quote: z.string(),
  round: z.number().int().min(0).nullable(),
  at: time.nullable(),
});

export const proposalSchema = z.object({
  title: z.string(),
  change: z.string(),
  where: z.enum(['ticket', 'setting']),
  workspace: z.string().nullable(),
  // Only a setting has one.
  place: z.string().nullable(),
  // What is known of the rounds that its claims opened. complete is false when a cost of them is missing.
  usd: z.number().min(0),
  complete: z.boolean(),
  // The waiting of the stops that have ended.
  waited_ms: z.number().min(0),
  // updated_at of the newest of its jobs.
  last_seen: time,
  proof: z.array(proofSchema).min(1),
});
export type Proposal = z.output<typeof proposalSchema>;

// stored is the proposal as the file of the proposals has it.
export const proposalId = (stored: unknown): string => createHash('sha256').update(JSON.stringify(stored)).digest('hex').slice(0, 16);

// Two claims are the same when these are. A job that is read again keeps such a claim.
type ClaimIdentity = Pick<Proposal['proof'][number], 'workspace' | 'ticket' | 'run' | 'kind' | 'text' | 'quote'>;
export const claimKey = ({ workspace, ticket, run, kind, text, quote }: ClaimIdentity): string => JSON.stringify([workspace, ticket, run, kind, text, quote]);

// ---------- The file ----------

const answerSchema = z.object({
  id: z.string().regex(PROPOSAL_ID),
  answer: z.enum(['yes', 'no']),
  at: time,
  // The ticket that was created from the proposal. Only a yes has one.
  ticket: z.object({ workspace: z.string(), ticket: z.string() }).nullable(),
  proposal: proposalSchema,
}).refine((one) => one.answer === 'yes' || one.ticket === null);
export type ProposalAnswer = z.output<typeof answerSchema>;

// The newest first.
const fileSchema = z.object({ answers: z.array(answerSchema) });

const answersPath = (stateDir: string): string => join(stateDir, ANSWERS_FILE);

// Never throws. Without the file there is no answer yet.
export async function readAnswers(stateDir: string): Promise<ProposalAnswer[] | 'unreadable'> {
  try {
    return fileSchema.safeParse(JSON.parse(await readFile(answersPath(stateDir), 'utf8'))).data?.answers ?? 'unreadable';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : 'unreadable';
  }
}

export const unreadableProposals = (): FactoryError => new FactoryError('proposals_unreadable', 'The proposals could not be read.');

// The end of the last answer that was asked for. sf serve alone writes the file.
let writing: Promise<unknown> = Promise.resolve();

// Saves an answer after those that were asked for before it, and gives the one that is then in force. A yes
// never changes and a no can become a yes; any other answer to an answered proposal changes nothing.
// openProposal gives the proposal while it is open beside these answers.
export function saveAnswer(
  stateDir: string, { id, answer, ticket }: Pick<ProposalAnswer, 'id' | 'answer' | 'ticket'>, openProposal: (answers: readonly ProposalAnswer[]) => Promise<Proposal | undefined>,
): Promise<{ answer: ProposalAnswer['answer'] }> {
  const saved = writing.then(async () => {
    const answers = await readAnswers(stateDir);
    if (answers === 'unreadable') {
      throw unreadableProposals();
    }
    const open = await openProposal(answers);
    const earlier = answers.find((one) => one.id === id);
    if (earlier !== undefined && (earlier.answer === 'yes' || answer === 'no')) {
      return { answer: earlier.answer };
    }
    const proposal = earlier?.proposal ?? open;
    if (proposal === undefined) {
      throw new FactoryError('proposal_gone', 'This proposal was renewed. Read the page again for the current ones.');
    }
    const kept: ProposalAnswer[] = [{ id, answer, at: new Date().toISOString(), ticket, proposal }, ...answers.filter((one) => one !== earlier)].slice(0, MAX_ANSWERS);
    await writeFileAtomic(answersPath(stateDir), Buffer.from(`${JSON.stringify({ answers: kept }, null, 2)}\n`));
    return { answer };
  });
  writing = saved.catch(() => undefined);
  return saved;
}

// The claims that these answers hold.
export const answeredClaims = (answers: readonly ProposalAnswer[]): ReadonlySet<string> => new Set(answers.flatMap(({ proposal }) => proposal.proof.map(claimKey)));

// ---------- What the model gets ----------

export interface ToldAnswer extends Pick<Proposal, 'title' | 'change'>, Pick<ProposalAnswer, 'answer'> {
  // When the change was made: the last change of the pushed job of its ticket, or without a ticket the time
  // of the yes. Null for a no and while no job of the ticket is pushed.
  made_at: string | null;
}

export async function toldAnswers(answers: readonly ProposalAnswer[], jobs: JobStore): Promise<ToldAnswer[]> {
  // A run that is archived while the jobs are listed can be missing in the list, so they are listed twice.
  const dirs = answers.some(({ ticket }) => ticket !== null) ? [...await jobs.listAll(), ...await jobs.listAll()] : [];
  const pushed = dirs.flatMap(({ workspace, job }) => (job?.state === 'pushed' ? [{ workspace, ticket: job.ticket, at: job.updated_at }] : []))
    .sort((a, b) => b.at.localeCompare(a.at));
  return answers.map(({ answer, at, ticket, proposal: { title, change } }) => {
    const made = ticket === null ? at : pushed.find((job) => job.workspace === ticket.workspace && job.ticket === ticket.ticket)?.at ?? null;
    return { title, change, answer, made_at: answer === 'no' ? null : made };
  });
}
