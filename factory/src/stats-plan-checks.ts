// What the readers of a plan ran, found and used, and what only one of them saw, from the saved plan
// checks: the plan check of Claude, that of Codex, and each own step beside them.
// ADR 0006 says when a finding is fixed, when it comes back and which readers are compared.
// A PlanReading keeps the texts of the findings. planCheckReaders gives out counts, sizes, days and
// amounts only.
import { costOf } from './job-cost.js';
import { sameText } from './ledger.js';
import { ownFindings, stepName } from './plan-steps.js';
import { oneLine } from './review.js';
import {
  type CheckAttempt, type CheckFinding, checkRow, isObject, type PlanCheckId, type PlanCheckVendor, type RecordedSize, type ReviewCheckRow, type Sized, textOf, timesOf, usedTokens,
} from './stats-checks.js';

// The saved checks of plans, by their readers.
export interface PlanChecks {
  // Both plan checks and every step with a record, in the order of the rows.
  ids: PlanCheckId[];
  // The size is that of the checked text. compared: another reader of the same check gave an answer too.
  attempts: Array<Sized<CheckAttempt<PlanCheckId>> & { compared: boolean }>;
  // The size is that of the text in which the reader raised the finding first.
  findings: Array<Sized<CheckFinding<PlanCheckId>>>;
  // The end of the last reader's answer of each check in which at least two readers gave one.
  compared: string[];
}

interface PlanFinding {
  serious: boolean;
  problem: string;
  // The same place in a later check: where without its line numbers, blanks and capital letters.
  where: string;
  // The parts of the repository or of the Task that it names, to compare the readers of one check.
  places: readonly string[];
}

// One reader's part of a saved check.
interface PlanPart {
  id: PlanCheckId;
  // A step is one reader, whichever vendor reads it. The plan checks of Claude and Codex are two.
  reader: string;
  step: string | null;
  vendor: PlanCheckVendor;
  at: string | null;
  usd: number | null;
  tokens: number | null;
  seconds: number | null;
  // Null when the reader gave no answer. The place in the list is what an answer of a later check counts
  // by, so a finding of the factory or one that cannot be read leaves a null.
  findings: ReadonlyArray<PlanFinding | null> | null;
  // The answers to the findings of the check that follow_up_of names.
  previous: ReadonlyArray<{ index: number; open: boolean }>;
}

export interface PlanReading {
  ended: number;
  sha256: string;
  size: RecordedSize;
  followUpOf: string | null;
  parts: readonly PlanPart[];
}

type PlanRaised = Sized<CheckFinding<PlanCheckId>> & { reader: string; where: string };

// A finding at one of these is the factory's own (scopeFindings and sliceFindings) and counts for no reader.
const FACTORY_WHERE: readonly unknown[] = ['scope:', 'slice norm'];
const DASH = '\\-\\u2010-\\u2015';
// A comma or a dash without a number behind it stays: it stands between two places.
const LINES = new RegExp(`:\\d+(?:\\s*[,${DASH}]+\\s*\\d+)*`, 'g');
// At most three digits and no ordinal, so a year or "2nd" is no number of a Decision and a range stays short.
const NUMBER = '\\d{1,3}(?!\\d|st\\b|nd\\b|rd\\b|th\\b)';
const DECISIONS = new RegExp(`\\bdecisions?\\b[\\s:#(*]*(${NUMBER}(?:\\s*(?:,\\s*and|,|and|or|&|to|[${DASH}])\\s*${NUMBER})*)`, 'g');
const BETWEEN = /,\s*and|,|and|or|&/;
// The longer heading first, for where two begin.
const HEADING = /\b(?:decisions taken without asking|decisions|goal|files|tests and acceptance|review brief)\b/;
const EXTENSION = /\.[a-z][a-z0-9]*$/;
const NO_FILES: readonly string[] = ['e.g', 'i.e', 'and/or'];

const placeOf = (where: string): string => where.toLowerCase().replace(LINES, '').replace(/\s+/g, '');

// The numbers after the word Decision or Decisions. A range stands for each number in it. After a dash
// a lower number begins something else, as in "Decision 6 - 2 files".
function decisionsIn(text: string): string[] {
  return [...text.matchAll(DECISIONS)].flatMap(([, list]) => list!.split(BETWEEN)).flatMap((part) => {
    const numbers = (part.match(/\d+/g) ?? []).map(Number);
    const [from = 0, to = from] = [numbers[0], numbers.at(-1)];
    return Array.from({ length: Math.max(to - from, 0) + 1 }, (_, index) => `decision ${from + index}`);
  });
}

// The last part of each path with a folder, and each word with an extension. A word without a letter,
// such as 5/6, is no path. A line can also stand in brackets behind the name.
function filesIn(text: string): string[] {
  return text.split(/[\s,;:#|`"'“”‘’–—]+/).map((word) => word.replace(/^[([{<*]+|(?:\(\d+)?[)\]}>*.!?]*$/g, '')).filter((word) => !NO_FILES.includes(word)).flatMap((word) => {
    const name = word.split('/').filter((part) => part !== '').at(-1) ?? '';
    return name !== '' && /\p{L}/u.test(word) && (word.includes('/') || EXTENSION.test(name)) ? [name] : [];
  });
}

function placesOf(where: string): string[] {
  const text = oneLine(where).toLowerCase();
  const named = [...filesIn(text), ...decisionsIn(text)];
  return named.length > 0 ? named : [HEADING.exec(text)?.[0] ?? placeOf(where)];
}

function findingOf(item: unknown): PlanFinding | null {
  if (!isObject(item) || FACTORY_WHERE.includes(item.where)) {
    return null;
  }
  const where = textOf(item.where);
  return { serious: item.severity === 'blocker' || item.severity === 'major', problem: textOf(item.problem), where: placeOf(where), places: placesOf(where) };
}

const answerOf = (output: unknown): unknown[] | null => (isObject(output) && Array.isArray(output.findings) ? output.findings : null);

// An answer names its finding as F1, F2 and so on. One that cannot be read says nothing.
function previousOf(value: unknown): PlanPart['previous'] {
  return (Array.isArray(value) ? value : []).filter(isObject).flatMap(({ id, status }) => {
    const number = /^F(\d+)$/.exec(textOf(id).trim().toUpperCase())?.[1];
    return number !== undefined && (status === 'resolved' || status === 'open') ? [{ index: Number(number) - 1, open: status === 'open' }] : [];
  });
}

const vendorOf = (part: Record<string, unknown>): PlanCheckVendor => (part.executor === 'codex' ? 'codex' : 'claude');

// step is null for a plan check. Of usd and tokens the row has only the one that its vendor has.
function partOf(part: Record<string, unknown>, step: string | null, vendor: PlanCheckVendor, findings: readonly unknown[] | null, used: { usd: number | null; tokens: unknown }): PlanPart {
  const id: PlanCheckId = step === null ? `${vendor}_plan_check` : `plan_step:${step}:${vendor}`;
  return {
    id, reader: step === null ? id : `plan_step:${step}`, step, vendor, ...timesOf(part), usd: vendor === 'codex' ? null : used.usd, tokens: vendor === 'codex' ? usedTokens(used.tokens) : null,
    findings: findings?.map(findingOf) ?? null, previous: previousOf(part.previous),
  };
}

// The dollars of the plan check itself: the record's without those of its steps. Null when one of them is
// not known, or when they do not add up.
function ownUsd(record: Record<string, unknown>, steps: ReadonlyArray<Record<string, unknown>>): number | null {
  const own = steps.map((step) => costOf(step.cost_usd)).reduce((left, usd) => (left === null || usd === null ? null : left - usd), costOf(record.cost_usd));
  // The sum of the record can be off by the last digits of a number.
  return own === null || own < -1e-9 ? null : Math.max(0, own);
}

// The parts of a saved check by their readers. Null without a readable end, because such a check has no
// place among those of its ticket. size is that of the checked text.
export function planReading(record: Record<string, unknown>, size: RecordedSize): PlanReading | null {
  const ended = Date.parse(textOf(record.ended_at));
  if (Number.isNaN(ended)) {
    return null;
  }
  const steps = (Array.isArray(record.own_steps) ? record.own_steps : []).filter(isObject);
  const vendor = vendorOf(record);
  const all = answerOf(record.output);
  // Lists of findings are all that ownFindings reads, and they are checked here.
  const lists = { output: { findings: all }, own_steps: steps.map((step) => ({ findings: step.findings, output: { findings: answerOf(step.output) ?? [] } })) };
  const own = all === null ? null : ownFindings(lists as unknown as Parameters<typeof ownFindings>[0]);
  return {
    ended, sha256: textOf(record.sha256), size, followUpOf: typeof record.follow_up_of === 'string' ? record.follow_up_of : null,
    parts: [
      partOf(record, null, vendor, own, { usd: ownUsd(record, steps), tokens: record.codex_tokens }),
      ...(vendor === 'claude' && isObject(record.codex) ? [partOf(record.codex, null, 'codex', answerOf(record.codex.output), { usd: null, tokens: record.codex.tokens })] : []),
      ...steps.filter(({ id }) => textOf(id) !== '').map((step) => partOf(step, textOf(step.id), vendorOf(step), answerOf(step.output), { usd: costOf(step.cost_usd), tokens: step.tokens })),
    ],
  };
}

type Answered = PlanPart & { findings: ReadonlyArray<PlanFinding | null> };
const isAnswered = (part: PlanPart): part is Answered => part.findings !== null;
const findingsOf = (part: Answered): PlanFinding[] => part.findings.filter((finding) => finding !== null);

// Whether only this reader saw the finding. The same words of another reader at the same where are the
// same finding, also as a nit. At another place of it only a serious finding of another reader counts.
function onlyOf(finding: PlanFinding, others: readonly PlanFinding[]): PlanRaised['only'] {
  if (others.some((other) => other.where === finding.where && sameText({ path: '', problem: other.problem }, { path: '', problem: finding.problem }))) {
    return null;
  }
  return others.some((other) => other.serious && other.places.some((place) => finding.places.includes(place))) ? 'perhaps' : 'surely';
}

// What a reader says of its own findings at each where of the check before. One open among several at a
// where stands for all of them.
function saidOf(part: PlanPart, before: PlanReading | undefined): Map<string, 'resolved' | 'open'> {
  const raised = before?.parts.find(({ reader }) => reader === part.reader)?.findings ?? [];
  const said = new Map<string, 'resolved' | 'open'>();
  for (const { index, open } of part.previous) {
    const where = raised[index]?.where;
    if (where !== undefined && said.get(where) !== 'open') {
      said.set(where, open ? 'open' : 'resolved');
    }
  }
  return said;
}

// readings: the checks of one ticket in the order of their ends. A finding that still goes on after the
// last of them is left once started says that a job of the ticket was created later.
function ticketFindings(readings: readonly PlanReading[], started: (after: number) => boolean): PlanRaised[] {
  const all: PlanRaised[] = [];
  let going: PlanRaised[] = [];
  for (const reading of readings) {
    const answered = reading.parts.filter(isAnswered);
    if (answered.length === 0) {
      continue;
    }
    const before = readings.find((other) => other !== reading && other.sha256 === reading.followUpOf && other.ended <= reading.ended);
    const said = new Map(answered.map((part) => [part.reader, saidOf(part, before)]));
    const raised = new Set(answered.flatMap((part) => findingsOf(part).filter(({ serious }) => serious).map(({ where }) => where)));
    going = going.filter((finding) => {
      const answer = said.get(finding.reader)?.get(finding.where);
      if (answer === 'open' || (answer === undefined && raised.has(finding.where))) {
        return true;
      }
      finding.end = answer === 'resolved' ? 'fixed' : 'inferred';
      return false;
    });
    const fresh = answered.flatMap((part) => {
      const others = answered.filter((other) => other !== part).flatMap(findingsOf);
      return findingsOf(part).filter(({ serious, where }) => serious && !going.some((old) => old.reader === part.reader && old.where === where))
        .map((finding): PlanRaised => ({ check: part.id, reader: part.reader, where: finding.where, size: reading.size, at: part.at, end: 'open', only: answered.length > 1 ? onlyOf(finding, others) : null }));
    });
    all.push(...fresh);
    going.push(...fresh);
  }
  if (going.length > 0 && started(readings.at(-1)!.ended)) {
    for (const finding of going) {
      finding.end = 'dropped';
    }
  }
  return all;
}

function byTicket<T extends { workspace: string; ticket: string }>(rows: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = `${row.workspace}/${row.ticket}`;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return groups;
}

// checks: the saved checks of the asked workspaces. jobs: every job of their tickets, archived ones too;
// a job of another ticket changes nothing.
export function planCheckReaders(
  checks: ReadonlyArray<{ workspace: string; ticket: string; reading: PlanReading | null }>, jobs: ReadonlyArray<{ workspace: string; ticket: string; created_at: string }>,
): PlanChecks {
  const started = byTicket(jobs);
  const findings = [...byTicket(checks)].flatMap(([key, rows]) => {
    const readings = rows.flatMap(({ reading }) => reading ?? []).sort((a, b) => a.ended - b.ended);
    return ticketFindings(readings, (after) => (started.get(key) ?? []).some((job) => Date.parse(job.created_at) > after));
  });
  const readings = checks.flatMap(({ reading }) => reading ?? []);
  const compared = readings.map(({ parts }) => parts.filter(isAnswered)).filter((answered) => answered.length > 1);
  const inCompared = new Set<PlanPart>(compared.flat());
  const parts = readings.flatMap(({ size, parts: own }) => own.map((part) => ({ part, size })));
  const steps = [...new Map(parts.flatMap(({ part: { id, step, vendor } }) => (step === null ? [] : [[id, { id, step, vendor }] as const]))).values()];
  steps.sort((a, b) => stepName(a.step).localeCompare(stepName(b.step)) || a.step.localeCompare(b.step) || a.vendor.localeCompare(b.vendor));
  return {
    ids: ['claude_plan_check', 'codex_plan_check', ...steps.map(({ id }) => id)],
    attempts: parts.flatMap(({ part, size }) => (part.at === null ? [] : [{
      check: part.id, at: part.at, run: isAnswered(part) ? 'verdict' as const : 'failed' as const, usd: part.usd, tokens: part.tokens, seconds: part.seconds, size, compared: inCompared.has(part),
    }])),
    findings: findings.map(({ check, at, end, only, size }) => ({ check, at, end, only, size })),
    compared: compared.flatMap((answered) => answered.flatMap(({ at }) => at ?? []).sort().at(-1) ?? []),
  };
}

// The rows of the readers of plans, each with its parts by the size of the checked text and by week.
export function planCheckRows(plans: PlanChecks, inPeriod: (at: string | null) => boolean): ReviewCheckRow[] {
  return plans.ids.flatMap((id) => {
    const attempts = plans.attempts.filter(({ check }) => check === id);
    const findings = plans.findings.filter(({ check }) => check === id);
    return checkRow<PlanCheckId>(id, { attempts, findings, usd: attempts, compared: attempts.filter(({ compared }) => compared) }, inPeriod);
  });
}
