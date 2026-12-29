// The proposals of the watcher (ADR 0008): what the model gets of the causes of the last days, the check of
// its answer, what each proposal could have saved, the file watcher-proposals.json in the state folder, which
// proposal is open, and the proposals in the answer of api/watcher. What the user answers is in
// watcher-answers.ts.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { MAX_MODEL_INPUT_CHARS } from './digest.js';
import { scrubText } from './execution/auto-land.js';
import type { Job, JobStore } from './jobs.js';
import { dateOf, localTime } from './local-time.js';
import { proposalsPrompt } from './prompts.js';
import { parseFrontMatter } from './task-file.js';
import {
  answeredClaims, claimKey, type Proposal, type ProposalAnswer, proposalId, proposalSchema, type proofSchema, readAnswers, saveAnswer, type ToldAnswer, unreadableProposals,
} from './watcher-answers.js';
import { readWatcher, type WatcherAttempt, type WatcherClaim, type WatcherView } from './watcher-records.js';

export type { Proposal } from './watcher-answers.js';
export const PROPOSALS_FILE = 'watcher-proposals.json';
export const MAX_PROPOSALS = 5;
// The claims and the pushed changes of this many local days go in, today included.
export const PROPOSAL_DAYS = 30;
// Stats counts the attempts of at most 90 days, and compares a day with the 30 before it.
const ATTEMPT_DAYS = 120;
// Jobs can be archived while they are read.
const READ_TIMES = 5;
const MAX_CHARS = { title: 120, change: 1200, place: 200 } as const;

// ---------- The answer of the model ----------

export const proposalsOutput = z.strictObject({
  proposals: z.array(z.strictObject({
    title: z.string().trim().min(1).max(MAX_CHARS.title).describe('What to change, in one line.'),
    change: z.string().trim().min(1).max(MAX_CHARS.change).describe('What is added or changed, where, and what is different the next time.'),
    where: z.enum(['ticket', 'setting']),
    workspace: z.string().nullable().describe('The workspace that the change belongs to. Null only for a setting of all workspaces.'),
    place: z.string().trim().max(MAX_CHARS.place).nullable().describe('For a setting: what to edit. Null for a ticket.'),
    claims: z.array(z.string()).min(1).describe('The IDs of the claims with this cause.'),
  })).max(MAX_PROPOSALS),
});
export type ProposalsOutput = z.output<typeof proposalsOutput>;
const { $schema: _draft, ...proposalsSchema } = z.toJSONSchema(proposalsOutput, { target: 'draft-7', io: 'input' });
export const PROPOSALS_SCHEMA: Record<string, unknown> = proposalsSchema;

// ---------- The file ----------

const time = z.iso.datetime();
const usd = z.number().min(0);

const fileSchema = z.object({
  // When the last try began. The days of its input count back from here.
  tried_at: time,
  // Null when the last try succeeded.
  error: z.string().nullable(),
  // Those of the last ATTEMPT_DAYS local days. An unknown price is null.
  attempts: z.array(z.object({ at: time, usd: usd.nullable() })),
  // The last try that succeeded, its beginning. This and the rest are null while none has.
  renewed_at: time.nullable(),
  model: z.string().nullable(),
  // How many jobs had a claim in the input.
  jobs: z.number().int().min(0).nullable(),
  cost: z.object({ usd: usd.nullable(), complete: z.boolean() }).nullable(),
  proposals: z.array(proposalSchema).nullable(),
}).refine((file) => [file.model, file.jobs, file.cost, file.proposals].every((one) => (one === null) === (file.renewed_at === null)));
export type ProposalsFile = z.output<typeof fileSchema>;

const proposalsPath = (stateDir: string): string => join(stateDir, PROPOSALS_FILE);

// ids are those of its proposals, in their order. Never throws. Undefined means that there was no try.
async function readWithIds(stateDir: string): Promise<{ file: ProposalsFile; ids: string[] } | 'unreadable' | undefined> {
  try {
    const stored: unknown = JSON.parse(await readFile(proposalsPath(stateDir), 'utf8'));
    const { data } = fileSchema.safeParse(stored);
    return data === undefined ? 'unreadable' : { file: data, ids: ((stored as { proposals: unknown[] | null }).proposals ?? []).map(proposalId) };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'unreadable';
  }
}

export async function readProposals(stateDir: string): Promise<ProposalsFile | 'unreadable' | undefined> {
  const read = await readWithIds(stateDir);
  return typeof read === 'object' ? read.file : read;
}

// The first of this many local days that end with the day of now.
const firstDay = (now: Date, days: number): string => dateOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1));
const dayOf = (ts: string): string => localTime(ts)?.slice(0, 10) ?? '';

type Renewed = Pick<ProposalsFile, 'renewed_at' | 'model' | 'jobs' | 'cost' | 'proposals'>;
export type ProposalsTry = Pick<ProposalsFile, 'tried_at' | 'attempts'> & ({ error: string } | (Renewed & { error: null }));

// Saves a try that has ended. One that failed keeps what the last good one had made.
export async function writeProposals(stateDir: string, before: ProposalsFile | undefined, one: ProposalsTry, now: Date): Promise<void> {
  const from = firstDay(now, ATTEMPT_DAYS);
  const { renewed_at = null, model = null, jobs = null, cost = null, proposals = null } = one.error === null ? one : before ?? {};
  const file: ProposalsFile = {
    tried_at: one.tried_at, error: one.error, attempts: [...(before?.attempts ?? []), ...one.attempts].filter(({ at }) => dayOf(at) >= from), renewed_at, model, jobs, cost, proposals,
  };
  await writeFileAtomic(proposalsPath(stateDir), Buffer.from(`${JSON.stringify(file, null, 2)}\n`));
}

// The attempts for Stats, and 1 when the file cannot be read.
export async function proposalAttempts(stateDir: string): Promise<{ attempts: readonly WatcherAttempt[]; unreadable: number }> {
  const file = await readProposals(stateDir);
  return { attempts: typeof file === 'object' ? file.attempts : [], unreadable: file === 'unreadable' ? 1 : 0 };
}

// ---------- What the model gets ----------

// A job whose record changed in the last days, with the claims of its reading.
export interface RecentRun {
  workspace: string;
  ticket: string;
  run: string;
  updated_at: string;
  pushed: boolean;
  title: string | null;
  // Null without a reading that has claims.
  read_at: string | null;
  claims: WatcherClaim[];
}

interface RecentDir {
  workspace: string;
  name: string;
  job: Job;
}

async function recentDirs(jobs: JobStore, now: Date): Promise<RecentDir[]> {
  const [from, to] = [firstDay(now, PROPOSAL_DAYS), dateOf(now)];
  return (await jobs.listAll()).flatMap(({ workspace, name, job }): RecentDir[] => (
    job !== undefined && dayOf(job.updated_at) >= from && dayOf(job.updated_at) <= to ? [{ workspace, name, job }] : []))
    .sort((a, b) => b.job.updated_at.localeCompare(a.job.updated_at));
}

const placesOf = (dirs: readonly RecentDir[]): string => JSON.stringify(dirs.map(({ workspace, name, job }) => JSON.stringify([workspace, name, job.created_at])).sort());

// Archived runs too, the one whose record changed last first. A run that is archived meanwhile has left the
// directory in which it was listed, or is missing in the list, so all are read again until each stands where
// it was listed, at most READ_TIMES times.
export async function recentRuns(jobs: JobStore, now: Date): Promise<RecentRun[]> {
  let dirs = await recentDirs(jobs, now);
  for (let time = 1; ; time += 1) {
    const runs = await runsIn(jobs, dirs);
    const after = await recentDirs(jobs, now);
    if (time === READ_TIMES || placesOf(after) === placesOf(dirs)) {
      return runs;
    }
    dirs = after;
  }
}

// Secrets are taken out of every text.
async function runsIn(jobs: JobStore, dirs: readonly RecentDir[]): Promise<RecentRun[]> {
  const runs: RecentRun[] = [];
  for (const { workspace, name, job } of dirs) {
    const reading = await readWatcher(jobs, workspace, name, job.created_at);
    const claims = typeof reading === 'object' ? reading.claims.map((claim) => ({ ...claim, text: scrubText(claim.text), quote: scrubText(claim.quote) })) : [];
    const task = await jobs.readTaskCopy(workspace, name).catch(() => undefined);
    const title = scrubText((task === undefined ? undefined : parseFrontMatter(task)?.get('title')) ?? '').trim();
    runs.push({
      workspace, ticket: job.ticket, run: job.created_at, updated_at: job.updated_at, pushed: job.state === 'pushed', title: title === '' ? null : title,
      read_at: typeof reading === 'object' && claims.length > 0 ? reading.read_at : null, claims,
    });
  }
  return runs;
}

// The runs without the claims of the answered proposals. A reading that has no other claim is no news.
export function withoutAnswered(runs: readonly RecentRun[], answers: readonly ProposalAnswer[]): RecentRun[] {
  const answered = answeredClaims(answers);
  return runs.map((run) => {
    const claims = run.claims.filter((claim) => !answered.has(claimKey({ ...run, ...claim })));
    return { ...run, claims, read_at: claims.length > 0 ? run.read_at : null };
  });
}

// Whether the last try began on an earlier day than today, or never.
export const mayTry = (before: ProposalsFile | undefined, now: Date): boolean => before === undefined || dayOf(before.tried_at) < dateOf(now);

// Whether a job of these days has a reading with claims from after the beginning of the last good renewal.
export function hasNews(before: ProposalsFile | undefined, runs: readonly RecentRun[]): boolean {
  const renewed = before?.renewed_at ?? null;
  return runs.some(({ read_at: at }) => at !== null && (renewed === null || Date.parse(at) > Date.parse(renewed)));
}

interface GivenClaim {
  run: RecentRun;
  claim: WatcherClaim;
}
export interface ProposalsAsk {
  prompt: string;
  // By the ID that the model knows it by.
  given: ReadonlyMap<string, GivenClaim>;
  workspaces: readonly string[];
}

// The longest prompt that still fits, or why none can be asked. The oldest titles go first, then the oldest
// answers, then the last claims. told has the newest answer first.
export function proposalsAsk(language: string, runs: readonly RecentRun[], told: readonly ToldAnswer[], workspaces: readonly string[]): ProposalsAsk | { error: string } {
  const all = runs.flatMap((run) => run.claims.map((claim): GivenClaim => ({ run, claim }))).map((one, index) => [`C${index + 1}`, one] as const);
  const claims = all.map(([id, { run, claim }]) => ({
    id, workspace: run.workspace, ticket: run.ticket, created_at: run.run, kind: claim.kind, guess: claim.guess, text: claim.text, quote: claim.quote,
  }));
  const pushed = runs.filter((run) => run.pushed && run.title !== null).map(({ updated_at, workspace, ticket, title }) => ({ updated_at, workspace, ticket, title }));
  const answered = [...told];
  const prompt = (): string => proposalsPrompt(language, { claims, pushed, answered, workspaces });
  let over = prompt().length - MAX_MODEL_INPUT_CHARS;
  for (const list of [pushed, answered, claims] as unknown[][]) {
    while (over > 0 && list.length > 0) {
      const last = JSON.stringify(list.pop());
      // The comma before an entry goes with it.
      over -= last.length + (list.length > 0 ? 1 : 0);
    }
  }
  return claims.length === 0 ? { error: 'the causes are too long' } : { prompt: prompt(), given: new Map(all.slice(0, claims.length)), workspaces };
}

// The number of jobs with a claim in the input.
export const askedJobs = ({ given }: ProposalsAsk): number => new Set([...given.values()].map(({ run }) => run)).size;

// ---------- The check of the answer, and the counting ----------

function counted(claims: readonly GivenClaim[]): Pick<Proposal, 'usd' | 'complete' | 'waited_ms' | 'last_seen' | 'proof'> {
  const rounds = claims.flatMap(({ claim }) => claim.rounds);
  const newest = claims.map(({ run }) => Date.parse(run.updated_at)).reduce((last, at) => Math.max(last, at));
  return {
    // Without the remainders of the binary sum, so that equal costs are equal in the order too.
    usd: Number(rounds.reduce((sum, round) => sum + (round.usd ?? 0), 0).toFixed(9)),
    complete: rounds.every((round) => round.complete && round.usd !== null),
    waited_ms: claims.flatMap(({ claim }) => claim.stops).reduce((sum, stop) => sum + (stop.waited_ms ?? 0), 0),
    last_seen: new Date(newest).toISOString(),
    proof: claims.map(({ run: { workspace, ticket, title, run }, claim: { kind, guess, text, quote, round, at } }) => ({ workspace, ticket, title, run, kind, guess, text, quote, round, at })),
  };
}

// The proposals that can stand, the one that could have saved most first. A claim stays with the first
// proposal that names it among those that can.
export function checkedProposals({ proposals }: ProposalsOutput, { given, workspaces }: ProposalsAsk): Proposal[] {
  const free = new Map(given);
  return proposals.flatMap(({ title, change, where, workspace, place: named, claims: ids }): Proposal[] => {
    const place = where === 'ticket' || named === null || named.trim() === '' ? null : named.trim();
    if ((workspace === null ? where === 'ticket' : !workspaces.includes(workspace)) || (where === 'setting' && place === null)) {
      return [];
    }
    const claims = ids.flatMap((id) => {
      const claim = free.get(id);
      free.delete(id);
      return claim === undefined ? [] : [claim];
    });
    return claims.length === 0 ? [] : [{ title, change, where, workspace, place, ...counted(claims) }];
  }).sort((a, b) => b.usd - a.usd || b.waited_ms - a.waited_ms);
}

// ---------- What is open, and an answer ----------

// Whether no answer holds one of its claims, by the claims of the answers.
const isOpen = ({ proof }: Proposal, answered: ReadonlySet<string>): boolean => !proof.some((claim) => answered.has(claimKey(claim)));

// ticket is the one that was created from the proposal, null without one.
export function answerProposal(stateDir: string, id: string, answer: ProposalAnswer['answer'], ticket: ProposalAnswer['ticket'] = null): Promise<Pick<ProposalAnswer, 'answer'>> {
  return saveAnswer(stateDir, { id, answer, ticket }, async (answers) => {
    const read = await readWithIds(stateDir);
    if (read === 'unreadable') {
      throw unreadableProposals();
    }
    const proposal = read?.file.proposals?.[read.ids.indexOf(id)];
    return proposal !== undefined && isOpen(proposal, answeredClaims(answers)) ? proposal : undefined;
  });
}

// ---------- The proposals in the answer of api/watcher ----------

type Standing = 'current' | 'archived' | 'gone';

export interface ShownProof extends z.output<typeof proofSchema> {
  // What the run is by now. A ticket can have a newer run.
  standing: Standing;
}
interface ShownText extends Omit<Proposal, 'proof'> {
  id: string;
  proof: ShownProof[];
}
export interface ShownProposal extends ShownText {
  // No answer holds one of its claims.
  open: boolean;
}
export interface ShownAnswer extends ShownText, Pick<ProposalAnswer, 'answer' | 'at'> {
  // The one that was created from it. standing: it has a current job, only archived ones, or none.
  ticket: { workspace: string; ticket: string; standing: Standing } | null;
}
export interface ShownProposals extends Omit<ProposalsFile, 'attempts' | 'proposals'> {
  proposals: ShownProposal[] | null;
  // The newest answer first.
  answered: ShownAnswer[];
}
export interface WatcherAnswer extends WatcherView {
  // Null when there was no try.
  proposals: ShownProposals | 'unreadable' | null;
}

const keyOf = (...parts: string[]): string => JSON.stringify(parts);

// 'unreadable' when one of the two files is there and cannot be read.
export async function shownProposals(stateDir: string, jobs: JobStore): Promise<WatcherAnswer['proposals']> {
  const [read, answers] = [await readWithIds(stateDir), await readAnswers(stateDir)];
  if (read === 'unreadable' || answers === 'unreadable') {
    return 'unreadable';
  }
  if (read === undefined) {
    return null;
  }
  const { attempts: _attempts, proposals, ...rest } = read.file;
  // By run, and by ticket, whose current job goes before its archived ones.
  const standing = new Map<string, Standing>();
  for (const { workspace, archived, job } of await jobs.listAll()) {
    if (job !== undefined) {
      standing.set(keyOf(workspace, job.ticket, job.created_at), archived ? 'archived' : 'current');
      standing.set(keyOf(workspace, job.ticket), archived ? standing.get(keyOf(workspace, job.ticket)) ?? 'archived' : 'current');
    }
  }
  const of = (...key: string[]): Standing => standing.get(keyOf(...key)) ?? 'gone';
  const shown = (id: string, proposal: Proposal): ShownText => ({ id, ...proposal, proof: proposal.proof.map((one) => ({ ...one, standing: of(one.workspace, one.ticket, one.run) })) });
  const held = answeredClaims(answers);
  return {
    ...rest,
    proposals: proposals?.map((proposal, index) => ({ ...shown(read.ids[index]!, proposal), open: isOpen(proposal, held) })) ?? null,
    answered: answers.map(({ id, answer, at, ticket, proposal }) => ({ ...shown(id, proposal), answer, at, ticket: ticket === null ? null : { ...ticket, standing: of(ticket.workspace, ticket.ticket) } })),
  };
}
