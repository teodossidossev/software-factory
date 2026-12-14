// The command steps (the workspace's tests and e2e command) as the workflow engine will read them,
// while the classic routing still drives every job: what a completed or bypassed run proves
// (readCommandCheck), the evidence each check that meets the quality floor cites
// (checkCommandEvidence), and MR preparation's continuation from the tests through the e2e step to
// the MR text turn (continueCommandChecks). The readers write nothing; they read the classic record
// of the job's iteration (<check>-<N>.json), its attachment (TestsRecord.workflow_result: the id of
// the unified result published for it) and that result's command proof (src/review-results.ts
// CommandProof), and they trust neither alone: the attachment and the proof must agree on the
// attempt, the tree and the source; the proof on the classic times, the exact command (its
// SHA-256) and the classic outcome (an Accept's accepted_from); every known tree (the classic
// record's, the proof's, the one asked for) on one value. A reuse is proved only through the result
// of the original pass it names (originalPass), read by its own id, so an overwritten classic
// record does not matter; reusedSource binds that pass when the test step writes a reuse. Anything not proved is a proof gap: needs_human after a completion or an
// Accept, a skip when a step was bypassed. No raw command and no evidence bytes leave this module.
import type { Job, JobStore } from '../jobs.js';
import type { Workspace } from '../registry.js';
import { evidenceBytes } from '../result-evidence.js';
import { readCommandAttempt } from '../review-result-store.js';
import { ATTEMPT_ID, type CommandProof, commandSha256, GIT_OBJECT, isIsoUtc, type ProofOutcome, readSource, type ReviewResult } from '../review-results.js';
import type { CommandSource, ReusedRun, TestsRecord } from '../test-command.js';
import type { JoinRecord, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import type { WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import type { WorkflowResult } from '../workflow-evaluator.js';
import type { E2eStep } from './e2e-step.js';
import type { TestsContext, TestStep } from './test-step.js';

// The command steps a workflow checks.
export type Check = 'tests' | 'e2e';
// One attempt of a check: the step, the iteration and the attempt id of its unified result.
export type AttemptRef = CommandSource & { step: Check };
// What a check's record amounts to: a pass of its own run, a pass proved on the same tree and
// command earlier, no run needed (skip), a failure, a run that could not happen, a proof gap, and
// the user's Accept over a failure or over an unavailable run.
export type Disposition = 'fresh_pass' | 'reused_pass' | 'skip' | 'failed'
  | 'unavailable' | 'needs_human' | 'accepted_failure' | 'accepted_unavailable';
// A check as the workflow engine reads it: its node result (null when there is none: a skip, a
// missing test command, a proof gap), its disposition and reason, whether it meets the quality
// floor (only with an evidence attempt), the attempt the result is (set only with a result), and
// the attempt whose evidence it cites.
export type CommandCheck = {
  result: WorkflowResult | null;
  disposition: Disposition;
  reason: string | null;
  floorEligible: boolean;
  attempt?: AttemptRef;
  evidenceAttempt?: AttemptRef;
};
// The evidence check: every required check cites a readable evidence file (the pass names the
// first check's), or the positions of the checks that do not.
export type EvidenceCheck = { status: 'pass'; attempt: AttemptRef; path: string }
  | { status: 'needs_human'; reason: 'no_readable_evidence'; missing: number[] };

// A classic record's attachment as read back.
interface Attachment {
  attempt: string;
  tree?: string;
  source?: CommandSource;
}

// Whether value is a plain object (not null, not an array).
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

// Whether two sources are the same, or both absent.
const sameSource = (a: CommandSource | undefined, b: CommandSource | undefined): boolean =>
  (a === undefined || b === undefined ? a === b : a.iteration === b.iteration && a.attempt === b.attempt);

// The attachment of a classic record: an attempt id, a lowercase Git tree and a source when present;
// undefined when it is missing or any part of it is malformed.
function readAttachment(record: TestsRecord): Attachment | undefined {
  const value: unknown = record.workflow_result;
  if (!isObject(value) || typeof value.attempt !== 'string' || !ATTEMPT_ID.test(value.attempt)) {
    return undefined;
  }
  if (value.tree !== undefined && (typeof value.tree !== 'string' || !GIT_OBJECT.test(value.tree))) {
    return undefined;
  }
  const source = value.source === undefined ? undefined : readSource(value.source);
  if (value.source !== undefined && source === undefined) {
    return undefined;
  }
  return { attempt: value.attempt, ...(value.tree !== undefined ? { tree: value.tree as string } : {}), ...(source !== undefined ? { source } : {}) };
}

// The classic record of the check on the job's iteration; undefined when there is none, it cannot
// be read, or it is not a record (an object with a command, its times and an outcome).
async function readRecord(jobs: JobStore, job: Job, check: Check): Promise<TestsRecord | undefined> {
  const record: unknown = await jobs.readTests(job.workspace, job.ticket, job.iteration, check).catch(() => undefined);
  return isObject(record) && typeof record.command === 'string' && typeof record.started_at === 'string' && typeof record.ended_at === 'string' && typeof record.outcome === 'string'
    ? (record as unknown as TestsRecord)
    : undefined;
}

// Whether a result's status is what its classic outcome maps to (commandOutcome): passed is pass,
// failed fail, unavailable needs_human, or, for e2e only, fail after a timeout (a timeout the port
// probe reclassified as unavailable).
function statusFits(check: Check, result: ReviewResult, outcome: ProofOutcome, record: TestsRecord): boolean {
  if (outcome === 'passed') {
    return result.status === 'pass';
  }
  if (outcome === 'failed') {
    return result.status === 'fail';
  }
  return result.status === 'needs_human' || (check === 'e2e' && result.status === 'fail' && record.timed_out === true);
}

// The result of check at source when it is the original pass a reuse stands for: a pass that is no
// reuse itself, on the iteration and from the start the reuse names, on tree, with the command
// whose SHA-256 is sha; undefined otherwise.
async function originalPass(jobs: JobStore, job: Job, check: Check, source: CommandSource, reused: Pick<ReusedRun, 'iteration' | 'started_at'>, tree: string, sha: string): Promise<ReviewResult | undefined> {
  if (source.iteration !== reused.iteration) {
    return undefined;
  }
  const result = await readCommandAttempt(jobs, job, check, source.iteration, source.attempt);
  const proof = result?.command_proof;
  return result !== undefined && proof !== undefined && result.status === 'pass' && result.reused_from === null && proof.outcome === 'passed' && proof.source === undefined
    && proof.started_at === reused.started_at && proof.tree === tree && proof.command_sha256 === sha ? result : undefined;
}

// The source a new reuse binds, from the record reusableRun selected (hit: its iteration and the
// record as read, before it may be overwritten): once that record is proved against its own result
// (provedRecord: its attachment and result agreeing on the attempt, tree and source, the times, the
// exact command and a pass; a reuse's source proved as its original pass) on tree, the original pass
// it stands for (its own result for a pass that ran; its source for a reuse); undefined when
// anything of it is not proved or tree is not known.
export async function reusedSource(jobs: JobStore, job: Job, check: Check, hit: { iteration: number; record: TestsRecord }, tree: string | undefined, command: string): Promise<CommandSource | undefined> {
  const { iteration, record } = hit;
  if (tree === undefined || record.outcome !== 'passed') {
    return undefined;
  }
  const found = await provedRecord(jobs, job, check, record, tree, command, undefined, iteration);
  if (found === undefined || found.proof.tree !== tree) {
    return undefined;
  }
  return found.source === undefined ? { iteration, attempt: found.attachment.attempt } : { iteration: found.source.iteration, attempt: found.source.attempt };
}

// What a proved record is: its attachment, its result and proof, the classic outcome it proves, and
// for a reuse the original pass and that pass's result as proved.
interface Proved {
  attachment: Attachment;
  result: ReviewResult;
  proof: CommandProof;
  outcome: ProofOutcome;
  source?: AttemptRef;
  original?: ReviewResult;
}

// Whether a record's reuse metadata is well formed: an object with a positive safe iteration, a
// start and a finite duration. Null or anything else is not, and proves nothing.
function wellFormedReuse(value: unknown): value is ReusedRun {
  return isObject(value) && typeof value.iteration === 'number' && Number.isSafeInteger(value.iteration) && value.iteration >= 1
    && typeof value.started_at === 'string' && typeof value.duration_ms === 'number' && Number.isFinite(value.duration_ms);
}

// The record of check on iteration (the job's by default) proved against its result, or undefined.
// bound: the attempt the attachment must name (a completion's; null: none was given), undefined for
// any. A record whose reuse metadata is present but malformed (null among them) is not proved.
async function provedRecord(jobs: JobStore, job: Job, check: Check, record: TestsRecord, tree: string | undefined, command: string, bound: string | null | undefined, iteration = job.iteration): Promise<Proved | undefined> {
  const attachment = readAttachment(record);
  if (attachment === undefined || (bound !== undefined && attachment.attempt !== bound) || (record.reused !== undefined && !wellFormedReuse(record.reused))) {
    return undefined;
  }
  const accepted = record.outcome === 'accepted_failing';
  const outcome = accepted ? record.accepted_from : record.outcome;
  if ((outcome !== 'passed' && outcome !== 'failed' && outcome !== 'unavailable') || (accepted && (outcome === 'passed' || !isIsoUtc(record.accepted_at)))) {
    return undefined;
  }
  const result = await readCommandAttempt(jobs, job, check, iteration, attachment.attempt);
  const proof = result?.command_proof;
  const sha = commandSha256(command);
  if (result === undefined || proof === undefined || record.command !== command || proof.command_sha256 !== sha || proof.started_at !== record.started_at
    || proof.ended_at !== record.ended_at || proof.outcome !== outcome || !statusFits(check, result, outcome, record) || result.reused_from !== (record.reused?.iteration ?? null)
    || attachment.tree !== proof.tree || !sameSource(attachment.source, proof.source)) {
    return undefined;
  }
  const known = [record.tree, proof.tree, tree].filter((each) => each !== undefined);
  if (known.some((each) => each !== known[0])) {
    return undefined;
  }
  if (record.reused === undefined) {
    return proof.source === undefined ? { attachment, result, proof, outcome } : undefined;
  }
  const original = proof.source === undefined || proof.tree === undefined ? undefined : await originalPass(jobs, job, check, proof.source, record.reused, proof.tree, sha);
  if (original === undefined || proof.source === undefined) {
    return undefined;
  }
  return { attachment, result, proof, outcome, source: { step: check, ...proof.source }, original };
}

// A check without a node result.
const unproved = (disposition: Disposition, reason: string): CommandCheck => ({ result: null, disposition, reason, floorEligible: false });

// A check with its node result: the attempt's id, the check as the step, no findings; floor-eligible
// with the attempt whose evidence it cites.
function proved(disposition: Disposition, status: WorkflowResult['status'], reason: string | null, attempt: AttemptRef, evidence?: AttemptRef): CommandCheck {
  return {
    result: { stepId: attempt.step, attempt: attempt.attempt, status, findings: [] }, disposition, reason, floorEligible: evidence !== undefined, attempt,
    ...(evidence !== undefined ? { evidenceAttempt: evidence } : {}),
  };
}

// The check of the job's iteration, for the workflow engine. tree: the tree the workflow asks for
// (undefined: not known); command: the workspace's command now (undefined: none configured). mode:
// a completion of the step (completedAttempt: the id it published, which the record's attachment
// must name) or a bypass (the step did not run: what the iteration's record already proves). Tests
// without a command are unavailable (test_command_missing), e2e without one a skip
// (e2e_unconfigured). A bypass with neither an Accept nor a proved reuse is a skip
// (no_reusable_pass); an unproved completion or Accept is needs_human (proof_gap). A pass of the
// completed run is fresh; a reuse, and a bypassed pass, needs the asked and the proved tree, both
// known, and cites the original pass; a failure fails with its result's reason, an unavailable run
// needs a human with the classic reason; an Accept over a failure passes once both trees are known
// and cites the failed attempt, one over an unavailable run still needs a human.
export async function readCommandCheck(jobs: JobStore, job: Job, check: Check, tree: string | undefined, command: string | undefined, mode: 'completion' | 'bypass', completedAttempt?: string): Promise<CommandCheck> {
  if (command === undefined) {
    return check === 'e2e' ? unproved('skip', 'e2e_unconfigured') : unproved('unavailable', 'test_command_missing');
  }
  const record = await readRecord(jobs, job, check);
  const accepted = record?.outcome === 'accepted_failing';
  const gap = accepted || mode === 'completion' ? unproved('needs_human', 'proof_gap') : unproved('skip', 'no_reusable_pass');
  if (record === undefined || (mode === 'bypass' && !accepted && record.outcome !== 'passed')) {
    return gap;
  }
  const found = await provedRecord(jobs, job, check, record, tree, command, mode === 'completion' ? completedAttempt ?? null : undefined);
  if (found === undefined) {
    return gap;
  }
  const current: AttemptRef = { step: check, iteration: job.iteration, attempt: found.attachment.attempt };
  // Every known tree agrees (provedRecord): both known is both the same.
  const treesKnown = tree !== undefined && found.proof.tree !== undefined;
  if (found.outcome === 'passed') {
    if (found.source === undefined && mode === 'completion') {
      return proved('fresh_pass', 'pass', null, current, current);
    }
    return treesKnown ? proved('reused_pass', 'pass', null, current, found.source ?? current) : gap;
  }
  if (found.outcome === 'failed') {
    if (!accepted) {
      return proved('failed', 'fail', found.result.reason ?? 'command_failed', current);
    }
    return treesKnown ? proved('accepted_failure', 'pass', 'accepted_failure', current, current) : gap;
  }
  // A guarded run's typed stop (TestsRecord.stop_code) is its reason; a classic run keeps its own.
  return proved(accepted ? 'accepted_unavailable' : 'unavailable', 'needs_human', record.stop_code ?? found.result.classic_reason ?? 'command_unavailable', current);
}

// The result whose evidence a floor-eligible check cites, when the check still holds now: the
// iteration's record, read again, still attaches its attempt and is proved against its result
// (provedRecord, with the record's own command, whose SHA-256 the proof must hold), as a pass or
// an Accept over a failure; it cites its own attempt with no source (a reuse or an Accept on a
// known tree), or, as a reuse, exactly the source it names, whose original pass is proved again
// against the reuse's tree, command and start. Undefined otherwise.
async function citedResult(jobs: JobStore, job: Job, attempt: AttemptRef, cited: AttemptRef): Promise<ReviewResult | undefined> {
  if (attempt.iteration !== job.iteration || cited.step !== attempt.step) {
    return undefined;
  }
  const record = await readRecord(jobs, job, attempt.step);
  const found = record === undefined ? undefined : await provedRecord(jobs, job, attempt.step, record, undefined, record.command, attempt.attempt);
  if (found === undefined || !(found.outcome === 'passed' || (found.outcome === 'failed' && record?.outcome === 'accepted_failing'))) {
    return undefined;
  }
  const own = cited.iteration === attempt.iteration && cited.attempt === attempt.attempt;
  if (own) {
    // A reuse of its own attempt and an Accept were floor-eligible only on a known tree.
    const fresh = found.outcome === 'passed' && found.source === undefined;
    return found.source === undefined && (fresh || found.proof.tree !== undefined) ? found.result : undefined;
  }
  return found.source !== undefined && sameSource(found.source, { iteration: cited.iteration, attempt: cited.attempt }) ? found.original : undefined;
}

// The evidence of one floor-eligible check: the result it cites once the check still holds
// (citedResult), and in that result's order the first evidence file evidenceBytes can read (a
// regular file in the attempt's own folder, no link on the way). An empty file counts for the
// tests (a test command that printed nothing keeps an empty log), never for the e2e specs.
async function checkEvidence(jobs: JobStore, job: Job, check: CommandCheck): Promise<{ attempt: AttemptRef; path: string } | undefined> {
  const { attempt, evidenceAttempt: cited } = check;
  const result = !check.floorEligible || check.result === null || attempt === undefined || cited === undefined ? undefined : await citedResult(jobs, job, attempt, cited);
  if (result === undefined || cited === undefined) {
    return undefined;
  }
  const jobDir = jobs.dir(job.workspace, job.ticket);
  for (const entry of result.evidence) {
    const bytes = await evidenceBytes(jobDir, result, entry.path);
    if (bytes !== undefined && (bytes.length > 0 || cited.step === 'tests')) {
      return { attempt: { step: cited.step, iteration: cited.iteration, attempt: cited.attempt }, path: entry.path };
    }
  }
  return undefined;
}

// The evidence the required checks cite: every check, in the order given, must cite a readable file
// of its own (checkEvidence); the pass names the first check's. needs_human (no_readable_evidence)
// with missing, the positions of the checks without one, when any has none, and for no check at all.
export async function checkCommandEvidence(jobs: JobStore, job: Job, checks: readonly CommandCheck[]): Promise<EvidenceCheck> {
  const found = await Promise.all(checks.map((check) => checkEvidence(jobs, job, check)));
  const missing = found.flatMap((each, index) => (each === undefined ? [index] : []));
  const first = found[0];
  return missing.length > 0 || first === undefined ? { status: 'needs_human', reason: 'no_readable_evidence', missing } : { status: 'pass', ...first };
}

// MR preparation re-entered by a check's stock continuation (an Accept over a proved failure, a
// Retry) at its destination attempt: each planned child whose check the iteration's record already
// proves (readCommandCheck's bypass: a pass of its own run, a reuse on the same tree and command, the
// user's Accept over the named failure) completes at once with the result the earlier attempt (before:
// the source attempt's join) bound, as the classic step skips it; a Retry's own check (retried) never
// does. handler: a child's action handler. Returns the checkpoint as it is after.
export async function carryProvedChecks(
  jobs: JobStore, job: Job, workspace: Partial<Pick<Workspace, 'testCommand' | 'e2eCommand'>> | undefined, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1,
  attempt: string, before: JoinRecord | undefined, handler: (childId: string) => string | undefined, retried: 'tests' | 'e2e' | undefined,
): Promise<WorkflowCheckpointV1> {
  const join = checkpoint.joins![attempt]!;
  const tree = (await jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined))?.commit_tree;
  let current = checkpoint;
  for (const childId of join.plan.childIds) {
    const check = handler(childId);
    const earlier = before?.childAttempts[childId] === undefined ? undefined : checkpoint.attempts[before.childAttempts[childId]!];
    if ((check !== 'tests' && check !== 'e2e') || check === retried || earlier?.resultRef === undefined || earlier.adapterAttempt === undefined) {
      continue;
    }
    const proved = await readCommandCheck(jobs, job, check, tree, check === 'e2e' ? workspace?.e2eCommand : workspace?.testCommand, 'bypass');
    if (proved.result?.status !== 'pass' || proved.attempt?.attempt !== earlier.adapterAttempt) {
      continue;
    }
    const child = join.childAttempts[childId]!;
    await store.bindResult(child, { adapterAttempt: earlier.adapterAttempt, resultRef: earlier.resultRef, ...(earlier.sourceRef !== undefined ? { sourceRef: earlier.sourceRef } : {}) });
    current = await store.completeChild(attempt, { stepId: childId, attempt: child, status: 'pass', findings: [] }, [], {});
  }
  return current;
}

// The check a workflow Retry asked to run again in the cursor's preparation attempt (its stock
// continuation's destination: a tests_unavailable Retry's tests, an e2e_unavailable one's e2e) while
// that check's child is not completed, its new result not bound yet: a replay of the preparation
// (MrPart.replayPreparation) runs it again too, whatever the iteration's record says.
export function retriedCheck(checkpoint: WorkflowCheckpointV1 | undefined): 'tests' | 'e2e' | undefined {
  const attempt = checkpoint?.position.attempt ?? null;
  const record = attempt === null ? undefined : Object.values(checkpoint!.continuations ?? {}).find((each) => each.action === 'retry' && each.route === 'workflow' && each.destination_attempt === attempt);
  const check = record === undefined ? undefined : record.original_stop.code === 'e2e_unavailable' ? 'e2e' : 'tests';
  const child = check === undefined ? undefined : checkpoint!.joins?.[attempt!]?.childAttempts[check];
  return child !== undefined && checkpoint!.attempts[child]?.disposition !== 'completed' ? check : undefined;
}

// MR preparation from its command steps on: the test command's run unless the iteration's tests are
// settled (passed or accepted), its pass going on to the e2e step; the e2e command's run unless none
// is configured or the iteration's e2e is settled, its pass going on to context.passed (the MR text
// turn); with neither to run, context.passed at once. context.retried: a workflow Retry's check, run
// even when the iteration's record settles it (an Accept over its unavailable run), the test run
// taking over no earlier pass (fresh): only its own new result earns credit. settings: the workspace's commands as the
// caller resolved them (the registry now, else the workspace in hand); workspace: the one the first
// step to run is started with (the test run, else the e2e run or context.passed).
export async function continueCommandChecks(
  tests: Pick<TestStep, 'start' | 'settled'>, e2e: Pick<E2eStep, 'start' | 'settled'>,
  job: Job, workspace: Workspace,
  settings: Pick<Workspace, 'testCommand' | 'e2eCommand' | 'e2ePorts'>, context: Omit<TestsContext, 'fresh'> & { retried?: 'tests' | 'e2e' },
): Promise<void> {
  const { testCommand: command, e2eCommand, e2ePorts = [] } = settings;
  const { attempts, passed, retried } = context;
  const afterTests = async (current: Job, at: Workspace): Promise<void> => (e2eCommand !== undefined && (retried === 'e2e' || !(await e2e.settled(current)))
    ? e2e.start(current, at, { command: e2eCommand, ports: e2ePorts }, { attempts, passed })
    : passed(current, at));
  if (command !== undefined && (retried === 'tests' || !(await tests.settled(job)))) {
    tests.start(job, workspace, command, { attempts, passed: afterTests, ...(retried === 'tests' ? { fresh: true } : {}) });
    return;
  }
  await afterTests(job, workspace);
}
