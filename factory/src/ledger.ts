// Track review findings in each job's ledger.json. Callers hold the job lock for read and write.
import * as z from 'zod/v4';
import type { ReviewItem, Severity } from './review.js';
import type { RuleChecks, RuleFinding } from './rule-checks.js';

export const LEDGER_STATUSES = ['open', 'fixed', 'contested', 'escalated', 'left', 'accepted_risk', 'user_fix'] as const;
export type LedgerStatus = (typeof LEDGER_STATUSES)[number];
export const ANSWERS = ['fixed', 'contested', 'escalated', 'left'] as const;
export type Answer = (typeof ANSWERS)[number];
export const DECISIONS = ['accept', 'fix'] as const;
export type Decision = (typeof DECISIONS)[number];
// IDs are allocated per job in Fix order.
export const LEDGER_ID = /^R[1-9]\d{0,5}$/;
// An empty string represents no ledger reference.
export const LEDGER_REF = /^(?:R[1-9]\d{0,5})?$/;
export type LedgerStop = 'review_disputed' | 'review_churn';

const entrySchema = z.strictObject({
  id: z.string().regex(LEDGER_ID),
  iteration: z.number().int().min(0),
  reviewer: z.string().min(1),
  severity: z.enum(['blocker', 'major', 'nit']),
  path: z.string(),
  problem: z.string(),
  expected: z.string(),
  status: z.enum(LEDGER_STATUSES),
  response: z.string(),
  // Evidence a reviewer can check independently.
  evidence: z.string(),
  // Counts blocking reopenings of fixed or left entries.
  reopened: z.number().int().min(0),
  // Iteration of the latest Fix that listed this entry.
  asked: z.number().int().min(0),
  // Ledger ID of the finding whose fix caused this one. Empty if unknown.
  caused_by: z.string(),
  // Why the reviewer reopened a contest. Cleared when the user settles it.
  dispute: z.strictObject({ reviewer: z.string(), iteration: z.number().int().min(0), reason: z.string() }).nullable(),
  // Null until the finding is settled.
  // Arbiter settlements record the reason and workflow resolution.
  // Batch settlements record the stop and offer IDs.
  settled: z.strictObject({
    decision: z.enum(DECISIONS), note: z.string(), at: z.iso.datetime(), by: z.literal('arbiter').optional(), reason: z.string().optional(), resolution: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    batch: z.strictObject({ stop_id: z.string(), offer_id: z.string() }).optional(),
  }).nullable(),
  // Iteration whose clean verdict closed the entry.
  fixed_by_clean: z.number().int().min(0).optional(),
});
export const ledgerSchema = z.array(entrySchema);
export type LedgerEntry = z.output<typeof entrySchema>;

export interface FixItem {
  id: string;
  item: ReviewItem;
  userNote?: string;
  by?: string;
}

// Raise sensitive and out-of-scope paths again while they are present and unaccepted.
// A Report answer alone cannot waive a path finding.
export const SENSITIVE_PROBLEM = 'Undeclared sensitive path.';
export const SCOPE_PROBLEM = "Outside the Task's scope.";
export const FACTORY_PROBLEMS: readonly string[] = [SENSITIVE_PROBLEM, SCOPE_PROBLEM];
// Rule findings recur while detected. A reviewer's path acceptance cannot waive them.
export const RULE_PROBLEM_PREFIX = "Breaks the workspace's rule ";
export const isFactoryProblem = (problem: string): boolean => FACTORY_PROBLEMS.includes(problem) || problem.startsWith(RULE_PROBLEM_PREFIX);
const isFactory = (entry: { problem: string }): boolean => isFactoryProblem(entry.problem);
export const factoryKey = (entry: { path: string; problem: string }): string => `${entry.problem}\n${entry.path}`;

export const RULE_GONE = "The workspace's rule checks no longer find it.";
const RULE_ASK = ' Change it so the rule holds, or contest a finding the rule should not cover (the user settles it).';
const isFinding = (value: unknown): value is RuleFinding => typeof value === 'object' && value !== null
  && typeof (value as RuleFinding).rule === 'string' && typeof (value as RuleFinding).path === 'string' && typeof (value as RuleFinding).message === 'string';

function ruleWhere(finding: RuleFinding): string {
  if (finding.path === '.' && finding.count !== undefined && finding.limit !== undefined) {
    return ` ${finding.count} changed files, more than ${finding.limit}.`;
  }
  const lines = Array.isArray(finding.lines) ? finding.lines : [];
  const more = (finding.matches ?? lines.length) - lines.length;
  return lines.length === 0 ? '' : ` Lines ${lines.join(', ')}${more > 0 ? ` and ${more} more` : ''}.`;
}

const ruleProblem = (finding: RuleFinding): string => `${RULE_PROBLEM_PREFIX}${finding.rule}.`;

const ruleItem = (finding: RuleFinding): ReviewItem => ({ severity: 'major', path: finding.path, problem: ruleProblem(finding), expected: `${finding.message}${ruleWhere(finding)}${RULE_ASK}` });

// Include whole-change findings in delta rounds even though '.' is outside the judged paths.
function judgedFindings(checks: RuleChecks | undefined, judged: readonly string[]): RuleFinding[] {
  const findings: unknown = checks?.findings;
  return (Array.isArray(findings) ? findings : []).filter(isFinding).filter((finding) => finding.path === '.' || judged.includes(finding.path));
}

export function ruleItems(checks: RuleChecks | undefined, judged: readonly string[], ledger: readonly LedgerEntry[]): ReviewItem[] {
  const accepted = new Set(ledger.filter((entry) => entry.status === 'accepted_risk').map(factoryKey));
  return judgedFindings(checks, judged).map(ruleItem).filter((item) => !accepted.has(factoryKey(item)));
}

// The reviewer name of the entries that no reviewer raised, and the title of their Fix.
export const CHECKS_NAME = 'Checks';

// What goes back before the reviews: the findings of marked rules that the round would raise and that
// have no entry yet. Any entry of the same rule and path, whatever its status, leaves it to the reviews.
export function earlyItems(checks: RuleChecks | undefined, judged: readonly string[], ledger: readonly LedgerEntry[]): ReviewItem[] {
  const known = new Set(ledger.map(factoryKey));
  return judgedFindings(checks, judged).filter((finding) => finding.early === true).map(ruleItem).filter((item) => !known.has(factoryKey(item)));
}

export function earlyEntries(ledger: readonly LedgerEntry[], items: readonly ReviewItem[], iteration: number): { ledger: LedgerEntry[]; items: FixItem[] } {
  const first = nextNumber(ledger);
  const numbered = items.map((item, index) => ({ id: `R${first + index}`, item }));
  return { ledger: [...ledger, ...numbered.map((fixItem) => openEntry(fixItem, CHECKS_NAME, iteration))], items: numbered };
}

// A new entry. The Fix of the same iteration asks for it.
const openEntry = ({ id, item }: FixItem, reviewer: string, iteration: number, causedBy = ''): LedgerEntry => ({
  id, iteration, reviewer, severity: item.severity, path: item.path, problem: item.problem, expected: item.expected,
  status: 'open', response: '', evidence: '', reopened: 0, asked: iteration, caused_by: causedBy, dispute: null, settled: null,
});

// Keep all open rule entries when checks are incomplete. Complete checks can clear a finding
// absent from the record, even when the round reviews only a subset of paths.
export function ruleKept(checks: RuleChecks | undefined, ledger: readonly LedgerEntry[]): Set<string> {
  const open = ledger.filter((entry) => entry.status === 'open' && entry.problem.startsWith(RULE_PROBLEM_PREFIX)).map(factoryKey);
  const complete = checks !== undefined && checks.more === 0 && checks.unchecked === 0 && Array.isArray(checks.findings) && Array.isArray(checks.problems) && checks.problems.length === 0;
  if (!complete) {
    return new Set(open);
  }
  const found = new Set(checks.findings.filter(isFinding).map((finding) => factoryKey({ path: finding.path, problem: ruleProblem(finding) })));
  return new Set(open.filter((key) => found.has(key)));
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
const blocks = (entry: { severity: Severity }): boolean => entry.severity !== 'nit';
export const SEVERITY_RANK: Record<Severity, number> = { nit: 0, major: 1, blocker: 2 };

export function entryItem(entry: LedgerEntry): ReviewItem {
  return { path: entry.path, problem: entry.problem, expected: entry.expected, severity: entry.severity };
}

export function fixItemLine({ id, item, userNote, by }: FixItem): string {
  const user = userNote === undefined ? '' : ` The user decided: fix.${oneLine(userNote) !== '' ? ` ${oneLine(userNote)}` : ''}`;
  const raised = by === undefined ? '' : ` (raised by ${by})`;
  return `[${id}, ${item.severity}] \`${oneLine(item.path)}\`: ${oneLine(item.problem)} Expected: ${oneLine(item.expected)}${user}${raised}`;
}

export function nextNumber(ledger: readonly LedgerEntry[]): number {
  return ledger.reduce((max, entry) => Math.max(max, Number(entry.id.slice(1))), 0) + 1;
}

export interface EvidenceContext {
  // Return undefined when a worktree file cannot be read safely.
  lines(path: string): Promise<number | undefined>;
  // Match a test name against the contents of worktree test files.
  testNamed(name: string): Promise<boolean>;
  sections: string[];
  userMessages?: readonly string[];
}

const PATH_LINE = /(?<![\w/.-])((?:[\w@.-]+\/)*[\w@-][\w@.-]*\.\w+):(\d+)(?:-\d+)?/gu;
const TEST_FILE = /(?<![\w/.-])((?:[\w@.-]+\/)*(?:[\w@.-]*[._-](?:test|spec)\.\w+|test_[\w.-]+\.\w+))(?![\w/:.-])/giu;
const TEST_NAME = /\btests?\b[^"'`\n]{0,40}["'`]([^"'`\n]{3,})["'`]/giu;
const SECTION = /§\s*([^|§\n]+)/gu;
const USER_MESSAGE = /\buser(?:'s)? message\b[^"`\n]{0,40}["`]([^"`\n]{8,})["`]/giu;
const MAX_QUOTE_CHARS = 200;

const insideWorktree = (path: string): boolean => !path.startsWith('/') && !path.split('/').includes('..');

// Check that evidence can be found independently. Normalize case and spaces in Task headings
// and user quotes. Without checkable evidence, the finding stays open.
export async function findEvidence(note: string, context: EvidenceContext): Promise<string> {
  const found: string[] = [];
  for (const match of note.matchAll(PATH_LINE)) {
    const [token, path, line] = match;
    const count = insideWorktree(path!) ? await context.lines(path!) : undefined;
    if (count !== undefined && Number(line) >= 1 && Number(line) <= count) {
      found.push(token);
    }
  }
  for (const match of note.matchAll(TEST_FILE)) {
    const path = match[1]!;
    if (insideWorktree(path) && !found.some((token) => token.startsWith(`${path}:`)) && (await context.lines(path)) !== undefined) {
      found.push(path);
    }
  }
  for (const match of note.matchAll(TEST_NAME)) {
    const name = match[1]!.trim();
    if (await context.testNamed(name)) {
      found.push(`test "${name}"`);
    }
  }
  const headings = context.sections.map((heading) => oneLine(heading).toLowerCase()).filter((heading) => heading !== '');
  for (const match of note.matchAll(SECTION)) {
    const text = oneLine(match[1]!).toLowerCase();
    const heading = headings.find((candidate) => text.startsWith(candidate));
    if (heading !== undefined) {
      found.push(`§${heading}`);
    }
  }
  const messages = (context.userMessages ?? []).map((text) => oneLine(text).toLowerCase());
  for (const match of note.matchAll(USER_MESSAGE)) {
    const quote = oneLine(match[1]!);
    if (quote !== '' && messages.some((text) => text.includes(quote.toLowerCase()))) {
      found.push(`user message "${cutQuote(quote)}"`);
    }
  }
  return [...new Set(found)].join('; ');
}

// Keep surrogate pairs intact when truncating.
function cutQuote(quote: string): string {
  if (quote.length <= MAX_QUOTE_CHARS) {
    return quote;
  }
  let end = MAX_QUOTE_CHARS - 1;
  const code = quote.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return `${quote.slice(0, end)}…`;
}

export function headings(text: string): string[] {
  let fenced = false;
  const result: string[] = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('```')) {
      fenced = !fenced;
    } else if (!fenced && /^#{1,6} /u.test(line)) {
      result.push(line.replace(/^#+\s+/u, '').trim());
    }
  }
  return result;
}

export interface ReportRow {
  id: string;
  answer: Answer;
  note: string;
}

const cellWord = (cell: string): string => cell.toLowerCase().replace(/[^a-z_]/gu, '');

// Accept decorated IDs and treat rejected as contested. The first valid row per ID wins.
export function reportRows(report: string): ReportRow[] {
  const rows = new Map<string, ReportRow>();
  for (const line of report.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) {
      continue;
    }
    const cells = trimmed.replace(/^\|/u, '').replace(/\|$/u, '').split('|').map((cell) => cell.trim());
    const idIndex = cells.findIndex((cell) => /^\W*R[1-9]\d*\W*$/u.test(cell));
    if (idIndex < 0) {
      continue;
    }
    const id = cells[idIndex]!.replace(/[^R\d]/gu, '');
    const answerIndex = cells.findIndex((cell, index) => index > idIndex && [...ANSWERS, 'rejected'].includes(cellWord(cell)));
    if (answerIndex < 0 || rows.has(id)) {
      continue;
    }
    const word = cellWord(cells[answerIndex]!);
    const answer: Answer = word === 'rejected' ? 'contested' : (word as Answer);
    rows.set(id, { id, answer, note: cells.slice(answerIndex + 1).join(' | ').trim() });
  }
  return [...rows.values()];
}

// A contest needs evidence and an escalation needs a note. Only nits can be left.
// A user-mandated fix needs a fixed answer.
export async function answerFix(ledger: LedgerEntry[], report: string, fix: number, context: EvidenceContext): Promise<{ ledger: LedgerEntry[]; escalated: LedgerEntry[] }> {
  const rows = new Map(reportRows(report).map((row) => [row.id, row]));
  const result: LedgerEntry[] = [];
  for (const entry of ledger) {
    const row = rows.get(entry.id);
    // A non-fixed answer to a simplification lets reviewers judge it again.
    if (entry.asked === fix && isSimplification(entry) && entry.status === 'accepted_risk' && row !== undefined && row.answer !== 'fixed') {
      result.push({ ...entry, status: 'left', response: row.note, settled: null });
      continue;
    }
    if (entry.asked !== fix || !['open', 'user_fix'].includes(entry.status)) {
      result.push(entry);
      continue;
    }
    const open = { ...entry, status: 'open' as const, response: row?.note ?? '', evidence: '' };
    if (row === undefined) {
      result.push(open);
    } else if (row.answer === 'fixed') {
      result.push({ ...open, status: 'fixed' });
    } else if (entry.status === 'user_fix') {
      result.push(open);
    } else if (row.answer === 'contested') {
      const evidence = await findEvidence(row.note, context);
      result.push(evidence === '' ? open : { ...open, status: 'contested', evidence });
    } else if (row.answer === 'escalated') {
      result.push(row.note === '' ? open : { ...open, status: 'escalated' });
    } else {
      result.push(blocks(entry) ? open : { ...open, status: 'left' });
    }
  }
  return { ledger: result, escalated: result.filter((entry) => entry.status === 'escalated' && entry.asked === fix) };
}

export type Applied = { ledger: LedgerEntry[]; dropped: ReviewItem[] } & (
  | { kind: 'stop'; code: LedgerStop; message: string }
  | { kind: 'fix'; items: FixItem[] }
  | { kind: 'clean' }
);

export interface VerdictInput {
  ledger: LedgerEntry[];
  items: ReviewItem[];
  extra: ReviewItem[];
  reviewer: string;
  iteration: number;
  // Only a deciding clean verdict can settle earlier open reviewer findings.
  decides?: boolean;
  // Keep these factory findings open without putting them in this verdict's Fix.
  keep?: ReadonlySet<string>;
}

const reviewerName = (reviewer: string): string => (reviewer === 'codex' ? 'Codex' : reviewer === 'claude' ? 'Claude' : reviewer);
const entryLabel = (entry: Pick<LedgerEntry, 'id' | 'severity' | 'path' | 'problem'>): string => `${entry.id} (${entry.severity}, \`${oneLine(entry.path)}\`): ${oneLine(entry.problem)}`;
const reasonOf = (item: ReviewItem): string => `${oneLine(item.problem)} Expected: ${oneLine(item.expected)}`;
export const MAX_STOP_MESSAGE = 2000;
const shorten = (text: string, limit: number): string => (text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`);

// Prefer fewer facts to cutting any below this length.
const MIN_FACT = 120;
const MAX_LEAD_IDS = 10;

function idList(ids: string[]): string {
  const shown = ids.slice(0, MAX_LEAD_IDS).join(', ');
  return ids.length > MAX_LEAD_IDS ? `${shown} and ${ids.length - MAX_LEAD_IDS} more` : shown;
}

// Keep the reply instructions whole. Reserve room for them before fitting the facts.
export function stopMessage(lead: string, facts: string[], tail: string, noun = 'findings', where = 'ledger.json'): string {
  const whole = [lead, ...facts, tail].join(' ');
  if (whole.length <= MAX_STOP_MESSAGE) {
    return whole;
  }
  const head = shorten(lead, 300);
  const room = MAX_STOP_MESSAGE - head.length - tail.length - 2;
  for (let count = facts.length; count >= 0; count -= 1) {
    const rest = facts.length - count;
    const more = rest > 0 ? [`… and ${rest} more ${noun}: see ${where}.`] : [];
    const free = room - more.reduce((total, line) => total + line.length + 1, 0) - count;
    const share = count === 0 ? 0 : Math.floor(free / count);
    if (count === 0 || share >= MIN_FACT) {
      const shown = facts.slice(0, count).map((fact) => shorten(fact, share));
      return [head, ...shown, ...more, tail].join(' ');
    }
  }
  return [head, tail].join(' ');
}

const QUESTION = 'Accept and prepare the MR (when Claude\'s review of the iteration is clean; the open findings are recorded as accepted risks for the rest of the job), continue (sf settle the entries or sf say), or back to planning (abort, keeping the branch)?';

export function sameText(entry: { path: string; problem: string }, item: { path: string; problem: string }): boolean {
  return oneLine(entry.path) === oneLine(item.path) && oneLine(entry.problem).toLowerCase() === oneLine(item.problem).toLowerCase();
}

// Prefer an accepted risk even if a reviewer omits its ID or names a different finding.
export function verdictTarget(ledger: readonly LedgerEntry[], item: ReviewItem, factory = false): LedgerEntry | undefined {
  const id = item.reopens?.trim() ?? '';
  const named = factory ? ledger.find((entry) => factoryKey(entry) === factoryKey(item)) : id === '' ? undefined : ledger.find((entry) => entry.id === id);
  return named?.status === 'accepted_risk' ? named : ledger.find((candidate) => candidate.status === 'accepted_risk' && sameText(candidate, item)) ?? named;
}

// Drop accepted risks first. A dispute stops the round for the user before reopen counts change.
// Check both forms of churn before closing findings.
export function applyVerdict(input: VerdictInput): Applied {
  const known = new Map(input.ledger.map((entry) => [entry.id, entry]));
  const ledger = input.ledger.map((entry) => ({ ...entry }));
  const target = (item: ReviewItem): LedgerEntry | undefined => verdictTarget(ledger, item);
  const name = reviewerName(input.reviewer);
  const factoryItems = new Set<ReviewItem>();
  const extras = input.extra.map((raised) => {
    const entry = ledger.find((candidate) => factoryKey(candidate) === factoryKey(raised));
    const reopening = entry === undefined ? raised : { ...raised, reopens: entry.id };
    factoryItems.add(reopening);
    return reopening;
  });
  const reasonFor = (item: ReviewItem): string => (!factoryItems.has(item)
    ? reasonOf(item)
    : item.problem.startsWith(RULE_PROBLEM_PREFIX)
      ? `The workspace's rule checks still find it on ${oneLine(item.path)}.`
      : `${name} does not accept the ${item.problem === SCOPE_PROBLEM ? "path outside the Task's scope" : 'undeclared sensitive path'} ${oneLine(item.path)} (it is not in its accepted_sensitive).`);

  // An independent defect caused by a simplification can be raised on its own.
  const all = [...input.items, ...extras];
  const dropped = all.filter((item) => target(item)?.status === 'accepted_risk');
  const items = all.filter((item) => target(item)?.status !== 'accepted_risk');

  const disputes = items.filter((item) => target(item)?.status === 'contested' && item.severity !== 'nit');
  if (disputes.length > 0) {
    const lines: string[] = [];
    for (const item of disputes) {
      const entry = target(item)!;
      entry.dispute = { reviewer: input.reviewer, iteration: input.iteration, reason: reasonFor(item) };
      lines.push(`${entryLabel(entry)} The Implementer contests it: ${oneLine(entry.response) || '(no note)'} Evidence: ${entry.evidence}. ${name} reopens it: ${reasonFor(item)}`);
    }
    const message = stopMessage(`${name} disputes the contest of ${idList(disputes.map((item) => target(item)!.id))}.`, lines, `Settle each disputed entry: accept the risk or must fix (sf settle <workspace> <ticket> <id> accept|fix [note]). ${QUESTION}`);
    return { kind: 'stop', code: 'review_disputed', message, ledger, dropped };
  }

  const carried = new Map<string, ReviewItem>();
  const churned: LedgerEntry[] = [];
  // Save the old answer for the churn message before reopening clears it.
  const previous = new Map<string, string>();
  for (const item of items) {
    const entry = target(item);
    if (entry === undefined) {
      continue;
    }
    if (entry.status === 'contested') {
      carried.set(entry.id, item);
      continue;
    }
    // A nit cannot reopen a settled fix or count toward churn.
    if ((entry.status === 'fixed' || entry.status === 'left') && item.severity !== 'nit') {
      previous.set(entry.id, `${oneLine(entry.problem)} (answered ${entry.status}${oneLine(entry.response) !== '' ? `: ${oneLine(entry.response)}` : ''})`);
      entry.status = 'open';
      entry.reopened += 1;
      const severity = SEVERITY_RANK[item.severity] >= SEVERITY_RANK[entry.severity] ? item.severity : entry.severity;
      Object.assign(entry, { severity, problem: item.problem, expected: item.expected, response: '', evidence: '' });
      delete entry.fixed_by_clean;
      if (entry.reopened >= 2) {
        churned.push(entry);
      }
    }
    carried.set(entry.id, item);
  }
  if (churned.length > 0) {
    const facts = churned.map((entry) => `${entryLabel(entry)} Before: ${previous.get(entry.id)}.`);
    const message = stopMessage(`${name} reopened ${idList(churned.map((entry) => entry.id))} a second time after it was fixed:`, facts, `The fixes do not settle it. ${QUESTION}`);
    return { kind: 'stop', code: 'review_churn', message, ledger, dropped };
  }

  // Count only reviewer findings when judging whether fixes are creating more work.
  const blockingItems = items.filter((item) => item.severity !== 'nit' && !factoryItems.has(item));
  const causedBy = (item: ReviewItem): string | undefined => {
    const id = item.caused_by?.trim() ?? '';
    return known.has(id) ? id : undefined;
  };
  if (blockingItems.length > 0 && blockingItems.every((item) => causedBy(item) !== undefined)) {
    const lines = blockingItems.map((item) => {
      const cause = known.get(causedBy(item)!)!;
      // Put the cause first so truncation cuts the new finding's text first.
      return `[${item.severity}] \`${oneLine(item.path)}\` (caused by ${cause.id}, the fix of: ${shorten(oneLine(cause.problem), 200)}): ${oneLine(item.problem)}`;
    });
    const message = stopMessage(`Every blocker and major item of ${name}'s review was caused by an earlier fix:`, lines, `The fixes are making the findings. ${QUESTION}`, 'items');
    return { kind: 'stop', code: 'review_churn', message, ledger, dropped };
  }

  // Close a factory finding only when it was neither raised, carried, nor kept.
  const raised = new Set(input.extra.map(factoryKey));
  const kept = (entry: LedgerEntry): boolean => isFactory(entry) && input.keep !== undefined && input.keep.has(factoryKey(entry));
  for (const entry of ledger) {
    if (isFactory(entry) && entry.status === 'open' && !raised.has(factoryKey(entry)) && !carried.has(entry.id) && !kept(entry)) {
      Object.assign(entry, { status: 'fixed', response: entry.problem.startsWith(RULE_PROBLEM_PREFIX) ? RULE_GONE : 'The reviewer accepted the path, or the change no longer has it.' });
    }
  }
  const extra = items.filter((item) => factoryItems.has(item));
  let number = nextNumber(ledger);
  const assign = (item: ReviewItem): FixItem => {
    const fixItem = { id: `R${number}`, item };
    number += 1;
    ledger.push(openEntry(fixItem, input.reviewer, input.iteration, causedBy(item)));
    return fixItem;
  };
  const blocking = [...blockingItems, ...extra];
  // Close only earlier open reviewer findings that the deciding verdict did not carry forward.
  if (input.decides === true && blocking.length === 0) {
    for (const entry of ledger) {
      if (entry.status === 'open' && blocks(entry) && !isFactory(entry) && entry.asked < input.iteration && !carried.has(entry.id)) {
        Object.assign(entry, { status: 'fixed', response: `Settled by the clean ${name} verdict of iteration ${input.iteration}.`, fixed_by_clean: input.iteration });
      }
    }
  }
  const pending = pendingEntries(ledger, input.iteration).filter((entry) => !carried.has(entry.id) && !kept(entry));
  if (blocking.length === 0 && pending.filter((entry) => entry.status === 'user_fix' || blocks(entry)).length === 0) {
    return { kind: 'clean', ledger, dropped };
  }
  const fixItem = (item: ReviewItem): FixItem => {
    const id = [...carried].find(([, carriedItem]) => carriedItem === item)?.[0];
    return id !== undefined ? { id, item } : assign(item);
  };
  const fixItems: FixItem[] = blocking.map(fixItem);
  for (const entry of pending.filter((candidate) => candidate.status === 'user_fix' || blocks(candidate))) {
    fixItems.push(userFixItem(entry));
  }
  fixItems.push(...items.filter((candidate) => candidate.severity === 'nit').map(fixItem));
  const asked = new Set(fixItems.map((fixItem) => fixItem.id));
  for (const entry of ledger) {
    if (asked.has(entry.id)) {
      entry.asked = input.iteration;
    }
  }
  return { kind: 'fix', items: fixItems, ledger, dropped };
}

function userFixItem(entry: LedgerEntry): FixItem {
  return entry.status === 'user_fix' ? { id: entry.id, item: entryItem(entry), userNote: entry.settled?.note ?? '' } : { id: entry.id, item: entryItem(entry) };
}

export function pendingEntries(ledger: LedgerEntry[], fix: number): LedgerEntry[] {
  return ledger.filter((entry) => (entry.status === 'open' || entry.status === 'user_fix') && entry.asked < fix);
}

export interface RoundProgress {
  open: number;
  raised: number;
  reopened: number;
  progress: boolean;
  least: number;
}

// Pass the lowest blocking count from earlier Fix rounds, or undefined for the first round.
export function roundProgress(before: LedgerEntry[], after: LedgerEntry[], least: number | undefined): RoundProgress {
  const earlier = new Map(before.map((entry) => [entry.id, entry]));
  const reopenedBy = (entry: LedgerEntry): boolean => {
    const was = earlier.get(entry.id);
    return was !== undefined && entry.reopened > was.reopened;
  };
  const open = after.filter((entry) => entry.status === 'open' && blocks(entry));
  const raised = open.filter((entry) => !earlier.has(entry.id) || reopenedBy(entry)).length;
  const reopened = after.filter(reopenedBy).length;
  if (least === undefined) {
    return { open: open.length, raised, reopened, progress: true, least: open.length };
  }
  return { open: open.length, raised, reopened, progress: open.length < least && reopened === 0, least: Math.min(least, open.length) };
}

export function userFixItems(ledger: LedgerEntry[], fix: number): { items: FixItem[]; ledger: LedgerEntry[] } {
  const pending = pendingEntries(ledger, fix).filter((entry) => entry.status === 'user_fix' || blocks(entry));
  // Only a pending user fix starts this Fix. The review can bring other open findings back.
  if (!pending.some((entry) => entry.status === 'user_fix')) {
    return { items: [], ledger };
  }
  const ids = new Set(pending.map((entry) => entry.id));
  return { items: pending.map(userFixItem), ledger: ledger.map((entry) => (ids.has(entry.id) ? { ...entry, asked: fix } : entry)) };
}

// Match the Fix number that hit the round limit so the next user message can carry those entries.
export function heldBackNote(ledger: LedgerEntry[], fix: number): string {
  const held = ledger.filter((entry) => (entry.status === 'open' || entry.status === 'user_fix') && entry.asked === fix);
  if (held.length === 0) {
    return '';
  }
  const lead = `The factory held back Fix ${fix} at the Fix round limit. Fix these findings unless the message above says otherwise, and answer each in the Report's \`## Fix ${fix} items\` table, as for a Fix section:`;
  return [lead, ...held.map((entry) => `- ${fixItemLine(userFixItem(entry))}`)].join('\n');
}

// Settle the arbiter's accepted risk as user_fix before building this note.
export function reopenedNote(ledger: LedgerEntry[], id: string, fix: number): string {
  const lead = `Fix this finding, and answer it in the Report's \`## Fix ${fix} items\` table, as for a Fix section:`;
  return [lead, ...ledger.filter((entry) => entry.id === id).map((entry) => `- ${fixItemLine(userFixItem(entry))}`)].join('\n');
}

export function unsettled(ledger: LedgerEntry[]): LedgerEntry[] {
  return ledger.filter((entry) => entry.status === 'escalated' || (entry.status === 'contested' && entry.dispute !== null));
}

// A user can reopen a risk accepted by the arbiter. The new settlement replaces the ledger note.
export function settle(ledger: LedgerEntry[], id: string, decision: Decision, note: string, at: string): LedgerEntry[] | string {
  const entry = ledger.find((candidate) => candidate.id === id);
  if (entry === undefined) {
    return `The ledger has no entry ${id}.`;
  }
  const reopened = entry.status === 'accepted_risk' && entry.settled?.by === 'arbiter' && decision === 'fix';
  if (entry.status !== 'escalated' && entry.status !== 'contested' && !reopened) {
    return `${id} is ${entry.status}; only an escalated or contested entry is settled, or a risk the arbiter accepted reopened with fix.`;
  }
  return ledger.map((candidate) => (candidate.id === id
    ? { ...candidate, status: decision === 'accept' ? 'accepted_risk' : 'user_fix', dispute: null, settled: { decision, note, at } }
    : candidate));
}

export function escalationMessage(escalated: LedgerEntry[]): string {
  const questions = escalated.map((entry) => `${entryLabel(entry)} Question: ${oneLine(entry.response)}`);
  return stopMessage(`The Implementer escalated ${idList(escalated.map((entry) => entry.id))}: only you know the answer.`, questions, 'Settle each: accept the risk or must fix (sf settle <workspace> <ticket> <id> accept|fix [note]); then the review runs, or the Fix you decided.');
}

// Record the user's simplifications as accepted risks so reviewers cannot ask to restore them.
export const SIMPLIFIER = 'simplify';
export const isSimplification = (entry: LedgerEntry): boolean => entry.reviewer === SIMPLIFIER;

export function settledLines(ledger: LedgerEntry[]): string[] {
  const settled = ledger.filter((entry) => entry.status !== 'open');
  if (settled.length === 0) {
    return ['None.'];
  }
  return settled.map((entry) => {
    if (isSimplification(entry) && entry.status === 'accepted_risk') {
      return `- ${entry.id} · simplified by the user's choice · \`${oneLine(entry.path)}\`: ${oneLine(entry.problem)} Do not ask to bring it back; a defect its removal causes is a new item, or reopens the entry whose fix the removal undid.`;
    }
    const parts = [`- ${entry.id} · ${entry.status} · ${entry.severity} · \`${oneLine(entry.path)}\`: ${oneLine(entry.problem)}`];
    if (oneLine(entry.response) !== '') {
      parts.push(`Response: ${oneLine(entry.response)}`);
    }
    if (entry.evidence !== '') {
      parts.push(`Evidence: ${entry.evidence}`);
    }
    if (entry.settled !== null) {
      parts.push(`The user decided: ${entry.settled.decision === 'accept' ? 'accept the risk' : 'fix'}${oneLine(entry.settled.note) !== '' ? ` (${oneLine(entry.settled.note)})` : ''}`);
    }
    return parts.join(' ');
  });
}

// Omit the user's simplifications from the findings shown on the Merge request screen.
export function notFixed(ledger: LedgerEntry[]): LedgerEntry[] {
  return ledger.filter((entry) => !isSimplification(entry) && (entry.status === 'accepted_risk' || entry.status === 'contested' || entry.status === 'left'));
}

const STATUS_WORDS: Partial<Record<LedgerStatus, string>> = { accepted_risk: 'accepted risk', contested: 'contested', left: 'left' };

export function notFixedLine(entry: LedgerEntry): string {
  const note = entry.status === 'accepted_risk' ? oneLine(entry.settled?.note ?? '') : '';
  const why = [note, oneLine(entry.response)].filter((text) => text !== '').join(' ');
  const evidence = entry.evidence !== '' ? ` Evidence: ${entry.evidence}.` : '';
  return `- ${entry.id} [${entry.severity}, ${STATUS_WORDS[entry.status] ?? entry.status}] \`${oneLine(entry.path)}\`: ${oneLine(entry.problem)}${why !== '' ? ` — ${why}` : ''}${evidence}`;
}

export function unappliedEntries(ledger: LedgerEntry[]): Array<ReviewItem & { id: string }> {
  return ledger
    .filter((entry) => entry.status === 'open' || entry.status === 'user_fix' || (entry.status === 'contested' && entry.dispute !== null))
    .map((entry) => ({ id: entry.id, ...entryItem(entry) }));
}
