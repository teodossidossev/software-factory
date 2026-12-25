// The journal of a workflow continuation (ADR 0006, an interrupted step): ContinuationRecord.intent,
// kept in workflow.checkpoint.json (src/workflow-checkpoint-schema.ts) and changed only through
// WorkflowCheckpointStore's recordContinuationEffect and markContinuationEffect; a part's move whose
// gate runs again also withdraws the state changes it saved and never made (withdrawStateChanges).
//
// An intent carries the job's iteration when the continuation was first staged and its effects in
// the order they were recorded. Each effect names its kind and selector (one per continuation), the
// SHA-256 of its saved input (a sidecar under continuation-inputs/, src/continuation-inputs.ts; a
// Say's: the bytes of its held request; null: none) and whether a durable proof of it was seen
// (done). An effect is recorded before its write and marked done once that write's proof was seen:
// a cut between the two leaves it recorded and not done, and the recovery probes it before it writes
// it again from its saved input.
//
// A continuation without intent (staged before the journal) has none and is replayed as before.
import { z } from 'zod';
import { FactoryError } from './errors.js';
import { JOB_STATES } from './jobs.js';
import { canonical, SHA256, stateError } from './workflow-snapshot.js';

export const JOURNAL_KINDS = ['branch', 'ledger', 'gate_override', 'skip', 'check_waiver', 'fix', 'fix_history', 'review_reset', 'job_write', 'event', 'launch', 'say'] as const;
export type JournalKind = (typeof JOURNAL_KINDS)[number];

// An effect of a continuation as the journal keeps it.
export interface JournalEffect {
  kind: JournalKind;
  selector: string;
  input_sha256: string | null;
  done: boolean;
}

// What a continuation intends: the job's iteration at its first staging and its effects in order.
export interface ContinuationIntent {
  iteration: number;
  effects: JournalEffect[];
}

const NUMBER = '[1-9][0-9]*';
const STATE = `(?:${JOB_STATES.join('|')})`;
// A runner request's queue ID (src/runner.ts's enqueue).
export const REQUEST_ID = /^[0-9]{15}-[0-9]{9}-[0-9a-f]{8}$/;
const REQUEST = REQUEST_ID.source.slice(1, -1);
const LEDGER = 'R[1-9][0-9]{0,5}';

// The selectors each kind takes.
const SELECTORS: Readonly<Record<JournalKind, RegExp>> = {
  branch: /^(?:go_on|fix|prepare)$/,
  ledger: /^(?:accept|settle|fix)$/,
  gate_override: new RegExp(`^${NUMBER}$`),
  skip: new RegExp(`^${NUMBER}$`),
  check_waiver: /^(?:tests|e2e)$/,
  fix: new RegExp(`^${NUMBER}$`),
  fix_history: new RegExp(`^${NUMBER}$`),
  review_reset: /^(?:gate|review)$/,
  job_write: new RegExp(`^(?:restore_stop|pin|publish|restart|transition/${STATE}/${NUMBER})$`),
  event: new RegExp(`^(?:gate_overridden|simplify_chosen|tests|e2e|user_action/say|user_action/settle/${LEDGER}|state/${STATE}/${NUMBER})$`),
  launch: /^(?:fix|review|mr_prep)$/,
  say: new RegExp(`^${REQUEST}$`),
};

// Whether a selector is one its kind takes.
export const validSelector = (kind: JournalKind, selector: string): boolean => Object.hasOwn(SELECTORS, kind) && SELECTORS[kind].test(selector);

// An effect's identity within its continuation, as job.json's continuation_write and an event's
// effect tag name it: <kind>:<selector>.
export const effectId = (kind: JournalKind, selector: string): string => `${kind}:${selector}`;

export const journalEffectSchema = z.strictObject({
  kind: z.enum(JOURNAL_KINDS), selector: z.string(), input_sha256: z.string().regex(SHA256).nullable(), done: z.boolean(),
}).refine((entry) => validSelector(entry.kind, entry.selector));

// An intent: its iteration and its effects, no two of one kind and selector.
export const intentSchema = z.strictObject({ iteration: z.int().min(0), effects: z.array(journalEffectSchema) })
  .refine((intent) => new Set(intent.effects.map((entry) => effectId(entry.kind, entry.selector))).size === intent.effects.length);

const conflict = (): FactoryError => new FactoryError('checkpoint_conflict', 'The checkpoint has changed.');

// What the journal reads of a continuation record.
type Journaled = { continued_at: string | null; intent?: ContinuationIntent };

// An effect recorded on a continuation (recordContinuationEffect's rules): appended with done false;
// the same kind, selector and input again is inert, even once the continuation was carried out;
// another input under them, a continuation without intent and a new effect on a carried-out one are
// checkpoint_conflict. True when appended.
export function appendEffect(record: Journaled | undefined, entry: Omit<JournalEffect, 'done'>): boolean {
  if (!validSelector(entry.kind, entry.selector) || (entry.input_sha256 !== null && !SHA256.test(entry.input_sha256))) {
    throw stateError('checkpoint', 'malformed');
  }
  const intent = record?.intent;
  if (intent === undefined) {
    throw conflict();
  }
  const found = intent.effects.find((each) => each.kind === entry.kind && each.selector === entry.selector);
  if (found !== undefined) {
    if (found.input_sha256 !== entry.input_sha256) {
      throw conflict();
    }
    return false;
  }
  if (record!.continued_at !== null) {
    throw conflict();
  }
  intent.effects.push({ kind: entry.kind, selector: entry.selector, input_sha256: entry.input_sha256, done: false });
  return true;
}

// An effect marked done (markContinuationEffect's rules): once; a repeat is inert, a missing effect
// checkpoint_conflict. True when marked.
export function markEffect(record: Journaled | undefined, kind: JournalKind, selector: string): boolean {
  const found = record?.intent?.effects.find((each) => each.kind === kind && each.selector === selector);
  if (found === undefined) {
    throw conflict();
  }
  if (found.done) {
    return false;
  }
  found.done = true;
  return true;
}

// The state changes of a journal without a proof (job_write transition/<to>/<n>) withdrawn, each with its event
// state/<to>/<n>: for a caller that knows them never made and makes the choice before them again, whose own change
// then takes the name; kept, one that is not made again would hold the continuation open. True when one was.
export function withdrawStateChanges(record: Journaled | undefined): boolean {
  const intent = record?.intent;
  const saved = new Set((intent?.effects ?? []).filter((entry) => entry.kind === 'job_write' && !entry.done && entry.selector.startsWith('transition/')).map((entry) => entry.selector.slice('transition/'.length)));
  if (intent === undefined || saved.size === 0) {
    return false;
  }
  intent.effects = intent.effects.filter((entry) => entry.done || !((entry.kind === 'job_write' || entry.kind === 'event') && saved.has(entry.selector.replace(/^(?:transition|state)\//u, ''))));
  return true;
}

// A record as staging compares it: its continued_at, a workflow route's decision and destination and
// its journal's effects left out; whether it has an intent, and the intent's iteration, kept.
export function stagedForm(record: Record<string, unknown> & { route: string; intent?: ContinuationIntent }): string {
  const { intent, ...rest } = record;
  return canonical({
    ...rest, continued_at: null, ...(record.route === 'workflow' ? { decision: null, destination_attempt: null } : {}),
    ...(intent !== undefined ? { intent: { iteration: intent.iteration } } : {}),
  });
}

// The effect of a kind and selector on a record's journal; undefined without one.
export const journalEntry = (intent: ContinuationIntent | undefined, kind: JournalKind, selector: string): JournalEffect | undefined =>
  intent?.effects.find((each) => each.kind === kind && each.selector === selector);
