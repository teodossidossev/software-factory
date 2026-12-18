// The ready-to-test hand-over: what the job was approved to do and what its delivery proves, for
// the dashboard's Merge request screen. Two records in the job's directory, each strict JSON written
// whole (writeFileAtomic, mode 0600) and read back only as a regular file with one link, opened
// without following a symbolic link:
// - approved-acceptance.json, frozen when the job is claimed (freezeApprovedAcceptance): the sha256
//   of the exact Task text, the first plan_approved of that sha256 by you in the ticket's history
//   (its time and receipt) and the Task's acceptance criteria, verbatim (acceptanceCriteria).
// - ready-to-test.json, written on each transfer to the checkout, before the checkout changes
//   (recordDeliveryEvidence): the delivered commit's tree and, for the delivery iteration's tests
//   and e2e records, the evidence files a proved pass or a proved Accept over a failure cites, or
//   the gap why there is none (GAP_CODES).
// A write that fails is logged as one fixed line and never stops the claim or the hand-over. readReadyToTest
// derives the job's hand-over view at read time: the package counts only for a finished hand-over
// whose record it matches, and each evidence file is read again before it is offered.
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { type Check, readCommandCheck } from './execution/workflow-command-adapters.js';
import { runGit } from './git.js';
import type { Job, JobStore } from './jobs.js';
import { evidenceBytes } from './result-evidence.js';
import { jobReviewResults, readCommandAttempt } from './review-result-store.js';
import { ATTEMPT_ID, attemptId, GIT_OBJECT, isIsoUtc, readSource, type ReviewResult } from './review-results.js';
import { taskSha256 } from './task-file.js';
import type { TestsRecord } from './test-command.js';
import type { HistoryEvent } from './ticket-history.js';

export const ACCEPTANCE_FILE = 'approved-acceptance.json';
export const READY_FILE = 'ready-to-test.json';
const SCHEMA_VERSION = 1;

// Why a hand-over is not ready to test; the page words each (web/review-results.ts).
export const GAP_CODES = [
  'command_unavailable', 'command_failed', 'proof_missing', 'tree_changed', 'proof_ambiguous', 'tree_unavailable', 'evidence_unavailable',
  'no_approval', 'history_unreadable', 'no_criteria', 'checklist_unavailable', 'package_unavailable',
] as const;
export type GapCode = (typeof GAP_CODES)[number];
// The gaps the approval snapshot itself may record.
const ACCEPTANCE_GAPS: readonly GapCode[] = ['no_approval', 'history_unreadable', 'no_criteria'];

// A gap, with the command step it is of (null: of the whole hand-over).
export interface Gap {
  code: GapCode;
  step: Check | null;
}
// An evidence file a required check cites: its step, the iteration and attempt of the result that
// lists it, its path in the job's directory, its file name, and whether the check is the user's
// Accept over a proved failure.
export interface EvidenceRef {
  step: Check;
  iteration: number;
  attempt: string;
  path: string;
  label: string;
  accepted_failure: boolean;
}
// What both records start with: the job they belong to (run: the job's created_at) and when written.
interface RecordHead {
  schema_version: 1;
  workspace: string;
  ticket: string;
  run: string;
  created_at: string;
}
export interface ApprovedAcceptance extends RecordHead {
  sha256: string;
  approved_at: string | null;
  receipt: { ts: string; by: 'you'; sha256: string } | null;
  criteria: string[];
  gap: GapCode | null;
}
export interface ReadyToTestRecord extends RecordHead {
  iteration: number;
  handover_at: string;
  commit: string;
  tree: string | null;
  e2e_required: boolean;
  evidence: EvidenceRef[];
  gaps: Gap[];
}
// The job's hand-over as the Merge request screen shows it (JobDetail.ready_to_test).
export interface ReadyToTestView {
  status: 'ready' | 'handed_over' | 'awaiting' | 'interrupted';
  run: string;
  reason: string | null;
  tree: string | null;
  criteria: string[];
  gaps: Array<{ code: GapCode; step: 'tests' | 'e2e' | null }>;
  evidence: Array<{ step: 'tests' | 'e2e'; iteration: number; attempt: string; path: string; label: string; accepted_failure: boolean; available: boolean }>;
}

type Identity = Pick<Job, 'workspace' | 'ticket' | 'created_at'>;
const STEPS: readonly Check[] = ['tests', 'e2e'];
const SHA256_HEX = /^[0-9a-f]{64}$/;
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const isCount = (value: unknown, least: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= least;
const isStep = (value: unknown): value is Check => value === 'tests' || value === 'e2e';
const isGapCode = (value: unknown): value is GapCode => (GAP_CODES as readonly unknown[]).includes(value);

// ---------- The acceptance criteria of a Task's text ----------

// The sections whose criteria are read, by their exact heading.
const CRITERIA_HEADINGS: ReadonlySet<string> = new Set(['## Acceptance', '## Acceptance criteria', '## Tests and acceptance']);
const HEADING = /^ {0,3}(#{1,2})(?:[ \t]|$)/;
// A line's leading spaces, its list markers ("- ", "1. - ") with the spaces after each, and a fence
// right after them, when there is one.
const FENCE_LINE = /^([ \t]*)((?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$))*)(`{3,}|~{3,})?/;
const FENCE_CLOSE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
// A list item's marker: a bullet or a number after at most three spaces, with the spaces after it.
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;
// A line's leading spaces and tabs.
const indentOf = (line: string): number => /^[ \t]*/.exec(line)![0].length;
// A lower heading at the start of a line: it starts a paragraph of its own, never continues one.
const SUBHEADING = /^#{3,6}(?:[ \t]|$)/;

// Follows fenced code blocks line by line: feed(line) says whether the line was inside an open
// fence (its closing fence included: inside), ended one by leaving its list item (ended), or was
// outside any (outside); a line that opens one is not inside, the next one is. A fence
// opens at most three spaces past the column its line's list context gives (0 outside a list, the
// content column of the list item it sits in), at the start of the line or after the list markers
// that start it ("- ```", "1. - ~~~"); a line indented further is indented code, no fence. It closes
// only at a fence line within three spaces of the context it opened in, or with the list item it
// sits in (that line then read as any other).
function fenceTracker(): (line: string) => 'inside' | 'ended' | 'outside' {
  let open: string | null = null;
  // The column of the list context the open fence sits in: a closing fence counts only within
  // three spaces of it; a line indented further is a line of the block.
  let openBase = 0;
  // The content column of the list item the lines are in; null outside a list.
  let list: number | null = null;
  return (line) => {
    // A fence in a list item ends with the item: a non-blank line indented less than its content.
    const ended = open !== null && openBase > 0 && line.trim() !== '' && indentOf(line) < openBase;
    if (ended) {
      open = null;
    }
    const after = ended ? 'ended' : 'outside';
    if (open !== null) {
      const close = FENCE_CLOSE.exec(line);
      if (close !== null && indentOf(line) <= openBase + 3 && close[1]![0] === open[0] && close[1]!.length >= open.length) {
        open = null;
      }
      return 'inside';
    }
    if (line.trim() === '') {
      return after;
    }
    const [, indent, markers, fence] = FENCE_LINE.exec(line)!;
    if (list !== null && indent!.length < list) {
      list = null;
    }
    if (indent!.length > (list ?? 0) + 3) {
      return after;
    }
    if (markers !== '') {
      list = indent!.length + markers!.length;
    }
    open = fence ?? null;
    openBase = list ?? 0;
    return after;
  };
}

// The criteria of one section's lines: each outer list item (a marker after at most three spaces,
// not indented to the open item's content) without its marker, its continuation lines and nested
// items (indented at least to its content) as written; each standalone paragraph as written; a
// fenced block belongs to the item or paragraph it starts in (or is a paragraph of its own).
function sectionCriteria(lines: readonly string[]): string[] {
  const criteria: string[] = [];
  const fenced = fenceTracker();
  let block: string[] | null = null;
  // The open outer item's content column (its marker with the spaces around it); null: no item open.
  let content: number | null = null;
  let blanks: string[] = [];
  const close = (): void => {
    if (block !== null) {
      criteria.push(block.join('\n'));
    }
    block = null;
    blanks = [];
  };
  for (const line of lines) {
    const fence = fenced(line);
    // The fence ended by leaving its own item: the outer item ends too only when the line leaves it
    // as well (no lazy continuation then); otherwise the line goes on in it as below.
    if (fence === 'ended' && (content === null || indentOf(line) < content)) {
      close();
      content = null;
    }
    if (fence === 'inside') {
      (block ??= []).push(...blanks, line);
      blanks = [];
      continue;
    }
    if (line.trim() === '') {
      if (block !== null) {
        blanks.push(line);
      }
      continue;
    }
    const inside: boolean = content !== null && indentOf(line) >= content;
    const marker: RegExpExecArray | null = inside ? null : LIST_ITEM.exec(line);
    if (marker !== null) {
      close();
      block = [line.slice(marker[0].length)];
      content = marker[0].length;
    } else if (block !== null && ((blanks.length === 0 && !SUBHEADING.test(line)) || inside)) {
      block.push(...blanks, line);
      blanks = [];
    } else {
      close();
      block = [line];
      content = null;
    }
  }
  close();
  return criteria;
}

// The acceptance criteria of a Task's text, verbatim and in order: of each section headed exactly
// ## Acceptance, ## Acceptance criteria or ## Tests and acceptance (after up to three spaces)
// directly under its # title (the front matter left out, a heading inside a fenced block not one,
// a block opened on a list item's line too), up to the next rank-1 or rank-2
// heading outside a fence.
export function acceptanceCriteria(content: string): string[] {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const end = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  const fenced = fenceTracker();
  const criteria: string[] = [];
  let titles = 0;
  let section: string[] | null = null;
  for (const line of lines.slice(end + 1)) {
    const heading = fenced(line) === 'inside' ? null : HEADING.exec(line);
    if (heading === null) {
      section?.push(line);
      continue;
    }
    if (section !== null) {
      criteria.push(...sectionCriteria(section));
    }
    titles += heading[1] === '#' ? 1 : 0;
    if (titles > 1) {
      return criteria;
    }
    section = titles === 1 && heading[1] === '##' && CRITERIA_HEADINGS.has(line.trim()) ? [] : null;
  }
  return section === null ? criteria : [...criteria, ...sectionCriteria(section)];
}

// ---------- The two records ----------

// The parsed JSON of name in the job's directory jobDir (a directory, not a link): a regular file
// with one link, opened without following a link and without blocking (a FIFO or a device in its
// place is opened at once, then refused before any read); undefined when it is missing, anything
// else, or not JSON.
async function readRecord(jobDir: string, name: string): Promise<unknown> {
  try {
    const dir = await lstat(jobDir);
    if (dir.isSymbolicLink() || !dir.isDirectory()) {
      return undefined;
    }
    const handle = await open(join(jobDir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const found = await handle.stat();
      return found.isFile() && found.nlink === 1 ? JSON.parse(await handle.readFile('utf8')) : undefined;
    } finally {
      await handle.close();
    }
  } catch { // missing, a link, unreadable or not JSON: no record
    return undefined;
  }
}

// value written as name in jobDir; a failure is logged as line, never thrown.
async function writeRecord(jobDir: string, name: string, value: unknown, line: string): Promise<void> {
  try {
    await writeFileAtomic(join(jobDir, name), Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8'), 0o600);
  } catch { // the hand-over goes on without the record: the dashboard shows the gap
    console.error(line);
  }
}

const head = (job: Identity): RecordHead => ({ schema_version: SCHEMA_VERSION, workspace: job.workspace, ticket: job.ticket, run: job.created_at, created_at: new Date().toISOString() });
const ownHead = (value: Record<string, unknown>, job: Identity): boolean =>
  value.schema_version === SCHEMA_VERSION && value.workspace === job.workspace && value.ticket === job.ticket && value.run === job.created_at && isIsoUtc(value.created_at);

const ACCEPTANCE_KEYS = ['schema_version', 'workspace', 'ticket', 'run', 'created_at', 'sha256', 'approved_at', 'receipt', 'criteria', 'gap'] as const;
// approved-acceptance.json as read back, for job: undefined unless every field is as written.
function parseAcceptance(value: unknown, job: Identity): ApprovedAcceptance | undefined {
  if (!isObject(value) || !hasKeys(value, ACCEPTANCE_KEYS) || !ownHead(value, job) || typeof value.sha256 !== 'string' || !SHA256_HEX.test(value.sha256)
    || !Array.isArray(value.criteria) || !value.criteria.every((each) => typeof each === 'string') || !(value.gap === null || (ACCEPTANCE_GAPS as readonly unknown[]).includes(value.gap))) {
    return undefined;
  }
  const { approved_at: at, receipt, criteria, gap } = value;
  if (at === null) {
    return receipt === null && criteria.length === 0 && (gap === 'no_approval' || gap === 'history_unreadable') ? (value as unknown as ApprovedAcceptance) : undefined;
  }
  const receiptOk = isObject(receipt) && hasKeys(receipt, ['ts', 'by', 'sha256']) && receipt.ts === at && receipt.by === 'you' && receipt.sha256 === value.sha256;
  return isIsoUtc(at) && receiptOk && (gap === 'no_criteria') === (criteria.length === 0) && (gap === null || gap === 'no_criteria') ? (value as unknown as ApprovedAcceptance) : undefined;
}

// The job's approval snapshot (approved-acceptance.json, frozen at the claim) read back and
// validated for exactly this run; undefined when it is missing, linked, malformed or another run's.
export async function readApprovedAcceptance(jobs: Pick<JobStore, 'dir'>, job: Identity): Promise<ApprovedAcceptance | undefined> {
  return parseAcceptance(await readRecord(jobs.dir(job.workspace, job.ticket), ACCEPTANCE_FILE), job);
}

const PACKAGE_KEYS = ['schema_version', 'workspace', 'ticket', 'run', 'created_at', 'iteration', 'handover_at', 'commit', 'tree', 'e2e_required', 'evidence', 'gaps'] as const;
const EVIDENCE_KEYS = ['step', 'iteration', 'attempt', 'path', 'label', 'accepted_failure'] as const;
const isEvidenceRef = (value: unknown): value is EvidenceRef => isObject(value) && hasKeys(value, EVIDENCE_KEYS) && isStep(value.step) && isCount(value.iteration, 1)
  && typeof value.attempt === 'string' && ATTEMPT_ID.test(value.attempt) && typeof value.path === 'string' && value.path !== '' && typeof value.label === 'string' && typeof value.accepted_failure === 'boolean';
const isGap = (value: unknown): value is Gap => isObject(value) && hasKeys(value, ['code', 'step']) && isGapCode(value.code) && (value.step === null || isStep(value.step));
// ready-to-test.json as read back, for job: undefined unless every field is as written.
function parsePackage(value: unknown, job: Identity): ReadyToTestRecord | undefined {
  return isObject(value) && hasKeys(value, PACKAGE_KEYS) && ownHead(value, job) && isCount(value.iteration, 0) && isIsoUtc(value.handover_at)
    && typeof value.commit === 'string' && GIT_OBJECT.test(value.commit) && (value.tree === null || (typeof value.tree === 'string' && GIT_OBJECT.test(value.tree)))
    && typeof value.e2e_required === 'boolean' && Array.isArray(value.evidence) && value.evidence.every(isEvidenceRef) && Array.isArray(value.gaps) && value.gaps.every(isGap)
    ? (value as unknown as ReadyToTestRecord)
    : undefined;
}

// ---------- At the claim ----------

// The approval snapshot of a claimed job, written once into its directory jobDir: the sha256 of
// content (the exact Task text the claim read), the first valid plan_approved of that sha256 by you
// among the ticket's history events (one read), and content's criteria. Without that approval, or
// when the history cannot be read, no time, no receipt and no criteria. A write that fails is
// logged; the claim goes on.
export async function freezeApprovedAcceptance(jobDir: string, history: { read(workspace: string, ticket: string): Promise<HistoryEvent[]> }, job: Identity, content: string): Promise<void> {
  const sha256 = taskSha256(content);
  let events: HistoryEvent[] | undefined;
  try {
    events = await history.read(job.workspace, job.ticket);
  } catch { // an unreadable history: recorded as the snapshot's gap
    events = undefined;
  }
  const approval = events?.find((event) => event.kind === 'plan_approved' && event.by === 'you' && event.sha256 === sha256 && isIsoUtc(event.ts));
  const criteria = approval === undefined ? [] : acceptanceCriteria(content);
  const record: ApprovedAcceptance = {
    ...head(job), sha256, approved_at: approval?.ts ?? null, receipt: approval === undefined ? null : { ts: approval.ts, by: 'you', sha256 },
    criteria, gap: events === undefined ? 'history_unreadable' : approval === undefined ? 'no_approval' : criteria.length === 0 ? 'no_criteria' : null,
  };
  await writeRecord(jobDir, ACCEPTANCE_FILE, record, 'Could not save the approved checklist.');
}

// ---------- At the hand-over ----------

// What one step's check gives the package: the evidence it cites, or its gap.
type StepEvidence = { evidence: EvidenceRef[] } | { gap: GapCode };

// The classic record of step on the delivery iteration, read as the command adapters read one
// (undefined when it is missing, unreadable or no record), and whether a file is there at all.
async function deliveryRecord(jobs: JobStore, job: Job, step: Check): Promise<{ present: boolean; record: TestsRecord | undefined }> {
  let record: unknown;
  try {
    record = await jobs.readTests(job.workspace, job.ticket, job.iteration, step);
  } catch { // there, but unreadable or not JSON: a record that proves nothing
    return { present: true, record: undefined };
  }
  const valid = isObject(record) && typeof record.command === 'string' && typeof record.started_at === 'string' && typeof record.ended_at === 'string' && typeof record.outcome === 'string';
  return { present: record !== undefined, record: valid ? (record as unknown as TestsRecord) : undefined };
}

// The evidence a result lists, as references (an empty list is a gap). An e2e attempt's comparison
// with the job's frozen target is never delivery evidence: it is left out, and never fills a gap.
function cited(step: Check, result: ReviewResult | undefined, accepted: boolean): StepEvidence {
  if (result === undefined || result.iteration === null) {
    return { gap: 'proof_missing' };
  }
  const evidence = result.evidence.filter((entry) => entry.kind !== 'comparison').map((entry) => ({ step, iteration: result.iteration!, attempt: result.attempt, path: entry.path, label: basename(entry.path), accepted_failure: accepted }));
  return evidence.length === 0 ? { gap: 'evidence_unavailable' } : { evidence };
}

// A record with an attachment: its proof as readCommandCheck's completion reads it on the delivered tree, with
// the recorded command and the attached attempt; a pass, a reuse or an Accept over a failure cites
// its evidence attempt once the attached result's own tree is the delivered one. A failure is
// command_failed on that tree too (proof_missing when its proof holds no tree); a run that could not happen, or an Accept over one, command_unavailable. A record
// proved only on another tree is tree_changed (command_unavailable for a run that could not happen
// there); an attachment that is malformed or not proved, proof_missing.
async function attachedEvidence(jobs: JobStore, job: Job, step: Check, record: TestsRecord, tree: string): Promise<StepEvidence> {
  const value: unknown = record.workflow_result;
  const valid = isObject(value) && typeof value.attempt === 'string' && ATTEMPT_ID.test(value.attempt)
    && (value.tree === undefined || (typeof value.tree === 'string' && GIT_OBJECT.test(value.tree))) && (value.source === undefined || readSource(value.source) !== undefined);
  if (!valid) {
    return { gap: 'proof_missing' };
  }
  const attempt = value.attempt as string;
  const check = await readCommandCheck(jobs, job, step, tree, record.command, 'completion', attempt);
  const own = await readCommandAttempt(jobs, job, step, job.iteration, attempt);
  // The tree the attached result's own proof holds: only it proves what the attempt checked.
  const provedTree = own?.command_proof?.tree;
  // Where the record says it ran, for telling another tree from no proof.
  const ownTree = provedTree ?? record.tree;
  switch (check.disposition) {
    case 'fresh_pass':
    case 'reused_pass':
    case 'accepted_failure': {
      const source = check.evidenceAttempt;
      if (!check.floorEligible || source === undefined || provedTree !== tree) {
        return { gap: 'proof_missing' };
      }
      return cited(step, await readCommandAttempt(jobs, job, step, source.iteration, source.attempt), check.disposition === 'accepted_failure');
    }
    case 'failed': // a failure proved on the delivered tree; one whose proof holds no tree proves nothing of it
      return { gap: provedTree === tree ? 'command_failed' : 'proof_missing' };
    case 'needs_human': {
      if (ownTree === undefined || ownTree === tree) {
        return { gap: 'proof_missing' };
      }
      const elsewhere = await readCommandCheck(jobs, job, step, ownTree, record.command, 'completion', attempt);
      // A run that could not happen needs a new run whatever tree it was on.
      const unavailable = ['unavailable', 'accepted_unavailable', 'skip'].includes(elsewhere.disposition);
      return { gap: elsewhere.disposition === 'needs_human' ? 'proof_missing' : unavailable ? 'command_unavailable' : 'tree_changed' };
    }
    default: // unavailable, accepted_unavailable, skip: a new run is needed
      return { gap: 'command_unavailable' };
  }
}

// The one unified result of step at iteration whose attempt id starts with the time of startedAt;
// a gap when there is none or more than one.
function legacyResult(results: readonly ReviewResult[], step: Check, iteration: number, startedAt: string): ReviewResult | GapCode {
  if (!isIsoUtc(startedAt)) {
    return 'proof_missing';
  }
  const prefix = attemptId(startedAt, '');
  const found = results.filter((result) => result.step === step && result.iteration === iteration && result.attempt.startsWith(prefix));
  return found.length === 0 ? 'proof_missing' : found.length > 1 ? 'proof_ambiguous' : found[0]!;
}

// A record without an attachment (written before results were attached): a run that could not
// happen and an Accept over one are command_unavailable on any tree; any other of another tree is
// tree_changed, one with no tree proof_missing. A failure, a pass or an Accept over a failure on the delivered tree is
// matched to its one unified result by the time it started (none or several: the proof gap), a
// failure is command_failed once that result failed; a reuse needs its own such result (a pass
// naming the iteration it reused), then follows to its original pass (no reuse, the same tree and
// command, the start it names), whose evidence it cites. The cited result must say pass for a pass
// and fail for the Accept.
async function legacyEvidence(jobs: JobStore, job: Job, step: Check, record: TestsRecord, tree: string, results: () => Promise<ReviewResult[]>): Promise<StepEvidence> {
  const accepted = record.outcome === 'accepted_failing';
  const failed = record.outcome === 'failed';
  // The outcome first: a run that could not happen needs a new run whatever tree it was on.
  if (!(failed || record.outcome === 'passed' || (accepted && record.accepted_from === 'failed' && isIsoUtc(record.accepted_at)))) {
    return { gap: accepted && record.accepted_from !== 'unavailable' ? 'proof_missing' : 'command_unavailable' };
  }
  if (record.tree !== undefined && record.tree !== tree) {
    return { gap: 'tree_changed' };
  }
  if (record.tree === undefined) {
    return { gap: 'proof_missing' };
  }
  if (failed) { // a failure on the delivered tree, proved by its one result, which failed
    const result = legacyResult(await results(), step, job.iteration, record.started_at);
    return { gap: typeof result === 'string' ? result : result.status === 'fail' ? 'command_failed' : 'proof_missing' };
  }
  let iteration = job.iteration;
  let startedAt = record.started_at;
  if (record.reused !== undefined) {
    // The reuse's own result first: the one of the delivery iteration from its start, a pass that
    // names the iteration it reused; only then the original pass it stands for.
    const own = accepted ? 'proof_missing' : legacyResult(await results(), step, job.iteration, record.started_at);
    if (typeof own === 'string') {
      return { gap: own };
    }
    const reused: unknown = record.reused;
    if (own.status !== 'pass' || !isObject(reused) || own.reused_from !== reused.iteration) {
      return { gap: 'proof_missing' };
    }
    const original = isObject(reused) && isCount(reused.iteration, 1) && reused.iteration <= job.iteration && typeof reused.started_at === 'string'
      ? await jobs.readTests(job.workspace, job.ticket, reused.iteration, step).catch(() => undefined)
      : undefined;
    if (accepted || original === undefined || original.reused !== undefined || original.outcome !== 'passed' || original.tree !== tree
      || original.command !== record.command || original.started_at !== (reused as { started_at: string }).started_at) {
      return { gap: 'proof_missing' };
    }
    iteration = (reused as { iteration: number }).iteration;
    startedAt = original.started_at;
  }
  const result = legacyResult(await results(), step, iteration, startedAt);
  if (typeof result === 'string') {
    return { gap: result };
  }
  return result.status === (accepted ? 'fail' : 'pass') && (accepted || result.reused_from === null) ? cited(step, result, accepted) : { gap: 'proof_missing' };
}

// The package of a transfer: for the delivery iteration's tests (always required) and e2e (required
// when the workspace has an e2e command or the iteration has a record), the evidence each cites or
// its gap; without the delivered tree, tree_unavailable and only the gaps of missing records.
export async function deliveryEvidence(jobs: JobStore, job: Job, e2eConfigured: boolean, tree: string | null): Promise<{ e2e_required: boolean; evidence: EvidenceRef[]; gaps: Gap[] }> {
  let all: ReviewResult[] | undefined;
  const results = async (): Promise<ReviewResult[]> => (all ??= await jobReviewResults(jobs, job));
  const evidence: EvidenceRef[] = [];
  const gaps: Gap[] = tree === null ? [{ code: 'tree_unavailable', step: null }] : [];
  let e2eRequired = e2eConfigured;
  for (const step of STEPS) {
    const { present, record } = await deliveryRecord(jobs, job, step);
    if (step === 'e2e') {
      e2eRequired ||= present;
      if (!e2eRequired) {
        continue;
      }
    }
    if (record === undefined) {
      gaps.push({ code: 'command_unavailable', step });
      continue;
    }
    if (tree === null) {
      continue;
    }
    const found = record.workflow_result !== undefined ? await attachedEvidence(jobs, job, step, record, tree) : await legacyEvidence(jobs, job, step, record, tree, results);
    if ('gap' in found) {
      gaps.push({ code: found.gap, step });
    } else {
      evidence.push(...found.evidence);
    }
  }
  return { e2e_required: e2eRequired, evidence, gaps };
}

// The delivered commit's tree in checkout; null when Git cannot resolve it.
async function deliveredTree(checkout: string, commit: string): Promise<string | null> {
  try {
    const result = await runGit(checkout, ['rev-parse', '--verify', '--quiet', `${commit}^{tree}`]);
    const tree = result.stdout.toString('utf8').trim();
    return result.code === 0 && GIT_OBJECT.test(tree) ? tree : null;
  } catch { // Git did not run: the tree is unresolved, a gap of the package
    return null;
  }
}

// ready-to-test.json of a transfer of job's commit saved (the hand-over's at, from the same input),
// written before the checkout changes: the delivered tree (<saved>^{tree} in checkout) and
// deliveryEvidence. Never throws: a failure anywhere is logged and the hand-over goes on.
export async function recordDeliveryEvidence(jobs: JobStore, job: Job, e2eConfigured: boolean, input: { checkout: string; saved: string; at: string }): Promise<void> {
  try {
    const tree = await deliveredTree(input.checkout, input.saved);
    const found = await deliveryEvidence(jobs, job, e2eConfigured, tree);
    const record: ReadyToTestRecord = { ...head(job), iteration: job.iteration, handover_at: input.at, commit: input.saved, tree, ...found };
    await writeRecord(jobs.dir(job.workspace, job.ticket), READY_FILE, record, 'Could not save delivery evidence.');
  } catch { // the package is the dashboard's only: the hand-over never waits for it
    console.error('Could not save delivery evidence.');
  }
}

// ---------- On the dashboard ----------

// Gaps without repeats, in order.
function distinct(gaps: readonly Gap[]): Gap[] {
  return gaps.filter((gap, index) => gaps.findIndex((other) => other.code === gap.code && other.step === gap.step) === index);
}

// Whether a listed evidence file can be served now: its exact attempt read again, and the file
// read as the evidence route reads it.
async function available(jobs: JobStore, job: Job, ref: EvidenceRef): Promise<boolean> {
  const result = await readCommandAttempt(jobs, job, ref.step, ref.iteration, ref.attempt);
  return result !== undefined && (await evidenceBytes(jobs.dir(job.workspace, job.ticket), result, ref.path)) !== undefined;
}

// The job's hand-over for its Merge request screen, derived now. A hand-over cut off by a restart
// (handover_interrupted, as the job's error or handoff_skipped) is interrupted, with its message; a
// prepared job waiting for review is awaiting the hand-over, with why it did not happen yet; a
// handed-over job counts its package only once the hand-over finished (no step) and the package
// is this job's, of its iteration, for exactly its hand-over's time and commit (package_unavailable
// and no files otherwise): ready with criteria, no gap and readable evidence for each required
// check, else handed_over with its gaps. Undefined in every other state.
export async function readReadyToTest(jobs: JobStore, job: Job): Promise<ReadyToTestView | undefined> {
  const interrupted = [job.error, job.handoff_skipped].find((entry) => entry?.code === 'handover_interrupted');
  const awaiting = job.state === 'ready_for_human_review' && job.prepared_commit !== null;
  if (interrupted === undefined && !awaiting && job.state !== 'handed_over') {
    return undefined;
  }
  const dir = jobs.dir(job.workspace, job.ticket);
  const acceptance = await readApprovedAcceptance(jobs, job);
  const criteria = acceptance?.criteria ?? [];
  const gaps: Gap[] = acceptance === undefined ? [{ code: 'checklist_unavailable', step: null }] : acceptance.gap === null ? [] : [{ code: acceptance.gap, step: null }];
  const base = { run: job.created_at, criteria, tree: null, evidence: [] };
  if (interrupted !== undefined) {
    return { ...base, status: 'interrupted', reason: interrupted.message, gaps };
  }
  if (awaiting) {
    return { ...base, status: 'awaiting', reason: job.handoff_skipped?.message ?? null, gaps };
  }
  const handover = job.handover;
  const found = parsePackage(await readRecord(dir, READY_FILE), job);
  if (handover === undefined || handover.step !== null || found === undefined || found.handover_at !== handover.at || found.commit !== handover.saved || found.iteration !== job.iteration) {
    return { ...base, status: 'handed_over', reason: null, gaps: [...gaps, { code: 'package_unavailable', step: null }] };
  }
  const evidence: ReadyToTestView['evidence'] = [];
  for (const ref of found.evidence) {
    evidence.push({ ...ref, available: await available(jobs, job, ref) });
  }
  const required = STEPS.filter((step) => step === 'tests' || found.e2e_required);
  // A required step without a gap of its own needs at least one listed file, and every one it lists readable.
  const unread = required.filter((step) => !found.gaps.some((gap) => gap.step === step)
    && (!evidence.some((ref) => ref.step === step) || evidence.some((ref) => ref.step === step && !ref.available)));
  const all = distinct([...gaps, ...found.gaps, ...unread.map((step): Gap => ({ code: 'evidence_unavailable', step }))]);
  const ready = criteria.length > 0 && all.length === 0;
  return { status: ready ? 'ready' : 'handed_over', run: job.created_at, reason: null, tree: found.tree, criteria, gaps: all, evidence };
}
