// approved-acceptance.json freezes the claimed Task's approval. ready-to-test.json records
// evidence for the delivered tree. A write failure is logged and the claim or hand-over proceeds.
// A package only counts for a finished hand-over. Evidence is verified again when displayed.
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

export const GAP_CODES = [
  'command_unavailable', 'command_failed', 'proof_missing', 'tree_changed', 'proof_ambiguous', 'tree_unavailable', 'evidence_unavailable',
  'no_approval', 'history_unreadable', 'no_criteria', 'checklist_unavailable', 'package_unavailable',
] as const;
export type GapCode = (typeof GAP_CODES)[number];
const ACCEPTANCE_GAPS: readonly GapCode[] = ['no_approval', 'history_unreadable', 'no_criteria'];

export interface Gap {
  code: GapCode;
  step: Check | null; // Null means the whole hand-over.
}
export interface EvidenceRef {
  step: Check;
  iteration: number;
  attempt: string;
  path: string; // Relative to the job directory.
  label: string;
  accepted_failure: boolean;
}
interface RecordHead {
  schema_version: 1;
  workspace: string;
  ticket: string;
  run: string; // The job's created_at.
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
  tree: string | null; // Null when Git cannot resolve the delivered commit's tree.
  e2e_required: boolean;
  evidence: EvidenceRef[];
  gaps: Gap[];
}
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

const CRITERIA_HEADINGS: ReadonlySet<string> = new Set(['## Acceptance', '## Acceptance criteria', '## Tests and acceptance']);
const HEADING = /^ {0,3}(#{1,2})(?:[ \t]|$)/;
// Capture indentation, any nested list markers, and the fence after them.
const FENCE_LINE = /^([ \t]*)((?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$))*)(`{3,}|~{3,})?/;
const FENCE_CLOSE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;
const indentOf = (line: string): number => /^[ \t]*/.exec(line)![0].length;
const SUBHEADING = /^#{3,6}(?:[ \t]|$)/;

// Closing markers count as inside. Opening markers count as outside unless the line ends a fence.
// A fence opens within three spaces of its list context. A nonblank line outdented past the
// list item's content column ends the fence and returns 'ended'.
function fenceTracker(): (line: string) => 'inside' | 'ended' | 'outside' {
  let open: string | null = null;
  // A closing marker more than three spaces past openBase belongs to the code block.
  let openBase = 0;
  // The list item's content column, or null outside a list.
  let list: number | null = null;
  return (line) => {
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

// Keep one criterion per outer list item or standalone paragraph. Preserve nested items and fences.
function sectionCriteria(lines: readonly string[]): string[] {
  const criteria: string[] = [];
  const fenced = fenceTracker();
  let block: string[] | null = null;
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
    // Leaving a nested fence can leave the outer item open. A dedent out of both closes it.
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

// Read the recognized sections under the first H1. Ignore headings inside fences, including
// fences opened on a list item's first line. Normalize line endings.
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

// Refuse symlinks for both the job directory and record. Require a single-link regular file.
// Open nonblocking so a FIFO cannot stall validation.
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
  } catch { // Missing, unreadable or invalid JSON counts as no record.
    return undefined;
  }
}

async function writeRecord(jobDir: string, name: string, value: unknown, line: string): Promise<void> {
  try {
    await writeFileAtomic(join(jobDir, name), Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8'), 0o600);
  } catch { // The record write failed. The dashboard can show the gap.
    console.error(line);
  }
}

const head = (job: Identity): RecordHead => ({ schema_version: SCHEMA_VERSION, workspace: job.workspace, ticket: job.ticket, run: job.created_at, created_at: new Date().toISOString() });
const ownHead = (value: Record<string, unknown>, job: Identity): boolean =>
  value.schema_version === SCHEMA_VERSION && value.workspace === job.workspace && value.ticket === job.ticket && value.run === job.created_at && isIsoUtc(value.created_at);

const ACCEPTANCE_KEYS = ['schema_version', 'workspace', 'ticket', 'run', 'created_at', 'sha256', 'approved_at', 'receipt', 'criteria', 'gap'] as const;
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

// An invalid snapshot or one from a different run counts as absent.
export async function readApprovedAcceptance(jobs: Pick<JobStore, 'dir'>, job: Identity): Promise<ApprovedAcceptance | undefined> {
  return parseAcceptance(await readRecord(jobs.dir(job.workspace, job.ticket), ACCEPTANCE_FILE), job);
}

const PACKAGE_KEYS = ['schema_version', 'workspace', 'ticket', 'run', 'created_at', 'iteration', 'handover_at', 'commit', 'tree', 'e2e_required', 'evidence', 'gaps'] as const;
const EVIDENCE_KEYS = ['step', 'iteration', 'attempt', 'path', 'label', 'accepted_failure'] as const;
const isEvidenceRef = (value: unknown): value is EvidenceRef => isObject(value) && hasKeys(value, EVIDENCE_KEYS) && isStep(value.step) && isCount(value.iteration, 1)
  && typeof value.attempt === 'string' && ATTEMPT_ID.test(value.attempt) && typeof value.path === 'string' && value.path !== '' && typeof value.label === 'string' && typeof value.accepted_failure === 'boolean';
const isGap = (value: unknown): value is Gap => isObject(value) && hasKeys(value, ['code', 'step']) && isGapCode(value.code) && (value.step === null || isStep(value.step));
function parsePackage(value: unknown, job: Identity): ReadyToTestRecord | undefined {
  return isObject(value) && hasKeys(value, PACKAGE_KEYS) && ownHead(value, job) && isCount(value.iteration, 0) && isIsoUtc(value.handover_at)
    && typeof value.commit === 'string' && GIT_OBJECT.test(value.commit) && (value.tree === null || (typeof value.tree === 'string' && GIT_OBJECT.test(value.tree)))
    && typeof value.e2e_required === 'boolean' && Array.isArray(value.evidence) && value.evidence.every(isEvidenceRef) && Array.isArray(value.gaps) && value.gaps.every(isGap)
    ? (value as unknown as ReadyToTestRecord)
    : undefined;
}

// Freeze the first valid approval for the exact Task text at claim time. Omit criteria without
// a matching approval. A failed write is logged and the claim proceeds.
export async function freezeApprovedAcceptance(jobDir: string, history: { read(workspace: string, ticket: string): Promise<HistoryEvent[]> }, job: Identity, content: string): Promise<void> {
  const sha256 = taskSha256(content);
  let events: HistoryEvent[] | undefined;
  try {
    events = await history.read(job.workspace, job.ticket);
  } catch { // An unreadable history becomes a snapshot gap.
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

type StepEvidence = { evidence: EvidenceRef[] } | { gap: GapCode };

// A read error counts as present so an unreadable E2E record still requires evidence.
async function deliveryRecord(jobs: JobStore, job: Job, step: Check): Promise<{ present: boolean; record: TestsRecord | undefined }> {
  let record: unknown;
  try {
    record = await jobs.readTests(job.workspace, job.ticket, job.iteration, step);
  } catch { // A read or parse error counts as present but proves no outcome.
    return { present: true, record: undefined };
  }
  const valid = isObject(record) && typeof record.command === 'string' && typeof record.started_at === 'string' && typeof record.ended_at === 'string' && typeof record.outcome === 'string';
  return { present: record !== undefined, record: valid ? (record as unknown as TestsRecord) : undefined };
}

// Exclude frozen-target comparisons. They cannot fill a gap in evidence for the delivered tree.
function cited(step: Check, result: ReviewResult | undefined, accepted: boolean): StepEvidence {
  if (result === undefined || result.iteration === null) {
    return { gap: 'proof_missing' };
  }
  const evidence = result.evidence.filter((entry) => entry.kind !== 'comparison').map((entry) => ({ step, iteration: result.iteration!, attempt: result.attempt, path: entry.path, label: basename(entry.path), accepted_failure: accepted }));
  return evidence.length === 0 ? { gap: 'evidence_unavailable' } : { evidence };
}

// Citing evidence requires the attached attempt's own tree proof even for a fresh pass.
// The record's tree can help identify a mismatch but cannot prove the run.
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
  const provedTree = own?.command_proof?.tree;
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
    case 'failed':
      return { gap: provedTree === tree ? 'command_failed' : 'proof_missing' };
    case 'needs_human': {
      if (ownTree === undefined || ownTree === tree) {
        return { gap: 'proof_missing' };
      }
      const elsewhere = await readCommandCheck(jobs, job, step, ownTree, record.command, 'completion', attempt);
      // An unavailable run needs a new attempt on any tree.
      const unavailable = ['unavailable', 'accepted_unavailable', 'skip'].includes(elsewhere.disposition);
      return { gap: elsewhere.disposition === 'needs_human' ? 'proof_missing' : unavailable ? 'command_unavailable' : 'tree_changed' };
    }
    default:
      return { gap: 'command_unavailable' };
  }
}

// Match an unattached record by the start timestamp in the attempt ID. Require a unique match.
function legacyResult(results: readonly ReviewResult[], step: Check, iteration: number, startedAt: string): ReviewResult | GapCode {
  if (!isIsoUtc(startedAt)) {
    return 'proof_missing';
  }
  const prefix = attemptId(startedAt, '');
  const found = results.filter((result) => result.step === step && result.iteration === iteration && result.attempt.startsWith(prefix));
  return found.length === 0 ? 'proof_missing' : found.length > 1 ? 'proof_ambiguous' : found[0]!;
}

// An unattached reuse needs proof of the reuse and of the original pass for this tree and command.
async function legacyEvidence(jobs: JobStore, job: Job, step: Check, record: TestsRecord, tree: string, results: () => Promise<ReviewResult[]>): Promise<StepEvidence> {
  const accepted = record.outcome === 'accepted_failing';
  const failed = record.outcome === 'failed';
  // Check availability first because a run that did not happen cannot prove any tree.
  if (!(failed || record.outcome === 'passed' || (accepted && record.accepted_from === 'failed' && isIsoUtc(record.accepted_at)))) {
    return { gap: accepted && record.accepted_from !== 'unavailable' ? 'proof_missing' : 'command_unavailable' };
  }
  if (record.tree !== undefined && record.tree !== tree) {
    return { gap: 'tree_changed' };
  }
  if (record.tree === undefined) {
    return { gap: 'proof_missing' };
  }
  if (failed) {
    const result = legacyResult(await results(), step, job.iteration, record.started_at);
    return { gap: typeof result === 'string' ? result : result.status === 'fail' ? 'command_failed' : 'proof_missing' };
  }
  let iteration = job.iteration;
  let startedAt = record.started_at;
  if (record.reused !== undefined) {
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

// An E2E command or record makes E2E proof required. Without a tree, skip proof checks but
// still flag required steps that lack a readable command record.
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

async function deliveredTree(checkout: string, commit: string): Promise<string | null> {
  try {
    const result = await runGit(checkout, ['rev-parse', '--verify', '--quiet', `${commit}^{tree}`]);
    const tree = result.stdout.toString('utf8').trim();
    return result.code === 0 && GIT_OBJECT.test(tree) ? tree : null;
  } catch { // Git could not run. Record an unresolved tree.
    return null;
  }
}

// Await this before changing the checkout. Use the same timestamp and commit as the hand-over.
// The record is for display. This never throws, so missing evidence cannot stop the transfer.
export async function recordDeliveryEvidence(jobs: JobStore, job: Job, e2eConfigured: boolean, input: { checkout: string; saved: string; at: string }): Promise<void> {
  try {
    const tree = await deliveredTree(input.checkout, input.saved);
    const found = await deliveryEvidence(jobs, job, e2eConfigured, tree);
    const record: ReadyToTestRecord = { ...head(job), iteration: job.iteration, handover_at: input.at, commit: input.saved, tree, ...found };
    await writeRecord(jobs.dir(job.workspace, job.ticket), READY_FILE, record, 'Could not save delivery evidence.');
  } catch { // Evidence collection failed. The hand-over can proceed.
    console.error('Could not save delivery evidence.');
  }
}

function distinct(gaps: readonly Gap[]): Gap[] {
  return gaps.filter((gap, index) => gaps.findIndex((other) => other.code === gap.code && other.step === gap.step) === index);
}

// Reopen the cited attempt and check its file with the same reader as the download route.
async function available(jobs: JobStore, job: Job, ref: EvidenceRef): Promise<boolean> {
  const result = await readCommandAttempt(jobs, job, ref.step, ref.iteration, ref.attempt);
  return result !== undefined && (await evidenceBytes(jobs.dir(job.workspace, job.ticket), result, ref.path)) !== undefined;
}

// Match the package to the finished hand-over so an interrupted or repeated transfer cannot
// expose an earlier transfer's evidence as current.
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
  // For a required step without a recorded gap, flag missing evidence or any unreadable file.
  const unread = required.filter((step) => !found.gaps.some((gap) => gap.step === step)
    && (!evidence.some((ref) => ref.step === step) || evidence.some((ref) => ref.step === step && !ref.available)));
  const all = distinct([...gaps, ...found.gaps, ...unread.map((step): Gap => ({ code: 'evidence_unavailable', step }))]);
  const ready = criteria.length > 0 && all.length === 0;
  return { status: ready ? 'ready' : 'handed_over', run: job.created_at, reason: null, tree: found.tree, criteria, gaps: all, evidence };
}
