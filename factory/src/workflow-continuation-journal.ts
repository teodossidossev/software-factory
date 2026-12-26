// Records continuation effects in the checkpoint (ADR 0006, Snapshot and restart).
// Journal changes go through the checkpoint store.
// Record each effect before writing it. If a crash leaves it pending, check durable proof before
// repeating the write from the saved input. A continuation without intent runs without the journal.
import { z } from 'zod';
import { FactoryError } from './errors.js';
import { JOB_STATES } from './jobs.js';
import { canonical, SHA256, stateError } from './workflow-snapshot.js';

export const JOURNAL_KINDS = ['branch', 'ledger', 'gate_override', 'skip', 'check_waiver', 'fix', 'fix_history', 'review_reset', 'job_write', 'event', 'launch', 'say'] as const;
export type JournalKind = (typeof JOURNAL_KINDS)[number];

export interface JournalEffect {
  kind: JournalKind;
  selector: string;
  // SHA-256 of the sidecar or held Say request. Null means no saved input.
  input_sha256: string | null;
  done: boolean;
}

export interface ContinuationIntent {
  // The job's iteration when the continuation was first staged.
  iteration: number;
  effects: JournalEffect[];
}

const NUMBER = '[1-9][0-9]*';
const STATE = `(?:${JOB_STATES.join('|')})`;
// Runner queue request ID.
export const REQUEST_ID = /^[0-9]{15}-[0-9]{9}-[0-9a-f]{8}$/;
const REQUEST = REQUEST_ID.source.slice(1, -1);
const LEDGER = 'R[1-9][0-9]{0,5}';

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

export const validSelector = (kind: JournalKind, selector: string): boolean => Object.hasOwn(SELECTORS, kind) && SELECTORS[kind].test(selector);

// job.json and events use this ID to match proof to the recorded effect.
export const effectId = (kind: JournalKind, selector: string): string => `${kind}:${selector}`;

export const journalEffectSchema = z.strictObject({
  kind: z.enum(JOURNAL_KINDS), selector: z.string(), input_sha256: z.string().regex(SHA256).nullable(), done: z.boolean(),
}).refine((entry) => validSelector(entry.kind, entry.selector));

export const intentSchema = z.strictObject({ iteration: z.int().min(0), effects: z.array(journalEffectSchema) })
  .refine((intent) => new Set(intent.effects.map((entry) => effectId(entry.kind, entry.selector))).size === intent.effects.length);

const conflict = (): FactoryError => new FactoryError('checkpoint_conflict', 'The checkpoint has changed.');

type Journaled = { continued_at: string | null; intent?: ContinuationIntent };

// An exact repeat is allowed even after the continuation finishes.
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

// Mark an effect done only after observing durable proof of its write.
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

// Withdraw only after verifying the transition was never written. Remove its pending event too,
// or the old effects can keep the journal open if the gate chooses a different transition.
export function withdrawStateChanges(record: Journaled | undefined): boolean {
  const intent = record?.intent;
  const saved = new Set((intent?.effects ?? []).filter((entry) => entry.kind === 'job_write' && !entry.done && entry.selector.startsWith('transition/')).map((entry) => entry.selector.slice('transition/'.length)));
  if (intent === undefined || saved.size === 0) {
    return false;
  }
  intent.effects = intent.effects.filter((entry) => entry.done || !((entry.kind === 'job_write' || entry.kind === 'event') && saved.has(entry.selector.replace(/^(?:transition|state)\//u, ''))));
  return true;
}

// Ignore completion time and journal progress on a staging replay, but keep the intent's iteration.
// For workflow routes, also ignore the decision and destination so replay keeps the saved ones.
export function stagedForm(record: Record<string, unknown> & { route: string; intent?: ContinuationIntent }): string {
  const { intent, ...rest } = record;
  return canonical({
    ...rest, continued_at: null, ...(record.route === 'workflow' ? { decision: null, destination_attempt: null } : {}),
    ...(intent !== undefined ? { intent: { iteration: intent.iteration } } : {}),
  });
}

export const journalEntry = (intent: ContinuationIntent | undefined, kind: JournalKind, selector: string): JournalEffect | undefined =>
  intent?.effects.find((each) => each.kind === kind && each.selector === selector);
