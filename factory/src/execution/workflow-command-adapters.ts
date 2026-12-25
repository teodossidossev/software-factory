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
// The quality floor before the commit is read here too (readFloor), and its Retry routed or refused
// (floorRetry, floorRetryAsked) before anything is written.
import { FactoryError } from '../errors.js';
import type { Job, JobStore } from '../jobs.js';
import type { Workspace } from '../registry.js';
import { evidenceBytes } from '../result-evidence.js';
import { readBoundResult, readCommandAttempt } from '../review-result-store.js';
import { ATTEMPT_ID, type CommandProof, commandSha256, GIT_OBJECT, isIsoUtc, type ProofOutcome, readSource, type ReviewResult } from '../review-results.js';
import type { CommandSource, ReusedRun, TestsRecord } from '../test-command.js';
import type { ContinuationRecord, JoinRecord, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { positionOf, type WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { evaluateCommand, type WorkflowContext, type WorkflowDecision, type WorkflowResult } from '../workflow-evaluator.js';
import { isStockTransition } from '../workflow-graph.js';
import { e2eAttemptOf, verifiedBaseline } from '../workflow-e2e-baseline.js';
import type { EffectiveWorkflow } from '../workflow.js';
import type { VerifiedSnapshot } from '../workflow-snapshot.js';
import type { E2eStep } from './e2e-step.js';
import { type EngineSelector, jobEngine, runEngine } from './workflow-dispatch.js';
import type { TestsContext, TestStep } from './test-step.js';

// Whether the cursor's stop is an inconclusive E2E comparison's (src/workflow-e2e-baseline.ts): the
// e2e attempt it originates from (its join's e2e child, or a standalone e2e step's own attempt),
// completed with a bound failed result, carries a comparison that is inconclusive, or whose proof does
// not hold against the job's target (verifiedBaseline).
export async function comparisonStop(jobDir: string, job: Pick<Job, 'target_commit'>, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow): Promise<boolean> {
  const attempt = e2eAttemptOf(checkpoint, workflow, checkpoint.position.attempt);
  const record = attempt === undefined ? undefined : checkpoint.attempts[attempt];
  if (record?.disposition !== 'completed' || record.e2eBaseline === undefined || record.resultRef === undefined) {
    return false;
  }
  const result = await readBoundResult(jobDir, record.resultRef);
  if (result === undefined || result.step !== 'e2e' || result.status !== 'fail') {
    return false;
  }
  const verdict = await verifiedBaseline(jobDir, job, checkpoint, attempt);
  return verdict === 'inconclusive' || verdict === 'unverified';
}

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
// tests (a test command that printed nothing keeps an empty log), never for the e2e specs. An e2e
// attempt's comparison with the job's frozen delivery target earns no credit: it is never cited.
async function checkEvidence(jobs: JobStore, job: Job, check: CommandCheck): Promise<{ attempt: AttemptRef; path: string } | undefined> {
  const { attempt, evidenceAttempt: cited } = check;
  const result = !check.floorEligible || check.result === null || attempt === undefined || cited === undefined ? undefined : await citedResult(jobs, job, attempt, cited);
  if (result === undefined || cited === undefined) {
    return undefined;
  }
  const jobDir = jobs.dir(job.workspace, job.ticket);
  for (const entry of result.evidence.filter((each) => each.kind !== 'comparison')) {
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
// signal: the guarded invocation's cancellation (a failed hook of the step): each check stops before
// it is read, and the check throws the signal's reason.
export async function checkCommandEvidence(jobs: JobStore, job: Job, checks: readonly CommandCheck[], signal?: AbortSignal): Promise<EvidenceCheck> {
  const found = await Promise.all(checks.map((check) => {
    signal?.throwIfAborted();
    return checkEvidence(jobs, job, check);
  }));
  signal?.throwIfAborted();
  const missing = found.flatMap((each, index) => (each === undefined ? [index] : []));
  const first = found[0];
  return missing.length > 0 || first === undefined ? { status: 'needs_human', reason: 'no_readable_evidence', missing } : { status: 'pass', ...first };
}

// The stop of the quality floor before the commit (the evidence step, src/execution/workflow-gate-reads.ts).
export const FLOOR_UNMET = 'workflow_floor_unmet';

// The pin a run on the merge is current for: the target commit a preparation selected and the job's base.
export type Pin = { target: string | null; base: string | null };

// The job's own pin: the target its preparation saved and its base.
export const pinOf = (job: Pick<Job, 'target_commit' | 'base_commit'>): Pin => ({ target: job.target_commit, base: job.base_commit });

// Where a classic record's pass ran, against pin: on the merge into the pinned target from the job's
// base (current: merged_into names both), on another merge (stale: a different target commit or
// base, even with the same tree; a malformed merged_into, or a pin without a target or a base,
// too), or not on a merge (none: the worktree,
// and every record that is no pass, an Accept on the merge included).
function mergeOf(record: TestsRecord | undefined, pin: Pin): 'current' | 'stale' | 'none' {
  const merged: unknown = record?.outcome === 'passed' ? record.merged_into : undefined;
  if (merged === undefined) {
    return 'none';
  }
  return isObject(merged) && pin.target !== null && pin.base !== null && merged.commit === pin.target && merged.base === pin.base ? 'current' : 'stale';
}

// The check as the quality floor and a continuation read it (readCommandCheck's bypass): a pass on
// the merge into the pinned target (mergeOf current) asked on its own recorded tree (none recorded:
// the tree is not known, so readCommandCheck proves no pass), a pass on a moved worktree on the tree
// its own result proves (IterationTree), any other record, an Accept always, on the iteration's tree; a
// pass on another merge proves nothing (no_reusable_pass) and runs again in the next preparation (staleCheck).
async function pinnedCheck(jobs: JobStore, job: Job, check: Check, { tree, moved }: IterationTree, command: string | undefined, pin: Pin): Promise<CommandCheck> {
  const record = command === undefined ? undefined : await readRecord(jobs, job, check);
  const merge = mergeOf(record, pin);
  if (merge === 'stale') {
    return unproved('skip', 'no_reusable_pass');
  }
  const own = moved && merge === 'none' && record?.outcome === 'passed' ? readAttachment(record)?.tree : undefined;
  return readCommandCheck(jobs, job, check, merge === 'current' ? record!.tree : own ?? tree, command, 'bypass');
}

// The iteration's commit_tree (undefined: not known), and whether the job's base moved since it was built
// (the meta's base_commit is another: a part rebased onto a newer commit of the ticket it builds on). The
// worktree then holds the change on the new base, another tree, so a pass there (none on a merge)
// is asked on the tree its own result proves. That lets no unseen change through: Commit commits commit_tree alone, and any other tree
// becomes the next iteration, with a review and checks of its own. An Accept is the user's word on the iteration's change, not on
// what the worktree became: over a failure of another tree it does not meet the floor.
type IterationTree = { tree: string | undefined; moved: boolean };
async function iterationTree(jobs: JobStore, job: Job): Promise<IterationTree> {
  const meta = await jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  const tree = meta?.commit_tree;
  return { tree, moved: tree !== undefined && meta?.base_commit !== undefined && meta.base_commit !== job.base_commit };
}

// Whether the iteration's record of check is, on a workflow run (runEngine with engine, else the
// claim's), a pass on another merge than the job's pin (mergeOf stale): it no longer settles the
// check, so MR preparation runs it again (continueCommandChecks' stale). A classic run never; a
// record that cannot be read is none: the check's own settled() decides.
export const staleCheck = (jobs: JobStore, engine: EngineSelector = jobEngine) => async (job: Job, check: Check): Promise<boolean> =>
  runEngine(engine, job) === 'workflow' && mergeOf(await readRecord(jobs, job, check), pinOf(job)) === 'stale';

// The stale of a preparation: staleCheck, and for one that takes a part off the commit of the ticket it builds on (offPart: its
// move, a Retry after that move stopped at Clean) any pass of the tests too, since that pass says nothing of the change on its
// new base. The test step then runs them there, or takes the pass over for exactly the same files. The user's Accept over a
// failure stays, and so does the e2e step's pass.
export const preparationStale = (jobs: JobStore, engine: EngineSelector = jobEngine, offPart = false) => async (job: Job, check: Check): Promise<boolean> =>
  (await staleCheck(jobs, engine)(job, check)) || (offPart && check === 'tests' && runEngine(engine, job) === 'workflow' && (await readRecord(jobs, job, check))?.outcome === 'passed');

// A required check of the frozen quality floor: its step's ID and its command.
export type RequiredCheck = { id: string; check: Check };

// The quality floor as read: met, or unmet with each required check that does not meet it and why
// ("<id>: <reason>"), those of them whose iteration's record is a pass on a merge (stale:
// passOnMerge), and, when every one meets it, those that cite no readable evidence file of their
// own (noEvidence); refused: the stop of an evidence check that refused to run (the guarded
// evidence builtin's).
export type Floor = { met: true } | { met: false; unmet: string[]; noEvidence: RequiredCheck[]; stale: RequiredCheck[]; refused?: { code: string; message: string } };

// Whether the iteration's record of a check is a pass on a merge (merged_into), with the
// workspace's command now (command: undefined when none is configured): on another merge than the
// job's pin, or on the current one without its proof (its attachment not written, say) on a tree
// that differs from the iteration's commit_tree (tree), both trees known. Asked only of a check that
// does not meet the floor; it says a run on the job's worktree (the floor's Retry) may.
function passOnMerge(record: TestsRecord | undefined, command: string | undefined, job: Job, tree: string | undefined): boolean {
  const merge = mergeOf(record, pinOf(job));
  return record !== undefined && command !== undefined && record.command === command
    && (merge === 'stale' || (merge === 'current' && record.tree !== undefined && tree !== undefined && record.tree !== tree));
}

// The frozen quality floor before the commit: each required check (in the snapshot's order) met by a
// pass of its own run, a pass reused on the same tree and command, or the user's Accept over a
// proved failure (pinnedCheck: readCommandCheck's bypass on the iteration's tree, a pass on
// the merge into the job's pinned target from its base on its own recorded tree), and each citing a
// readable evidence file of its own (evidenceOf: checkCommandEvidence, or the gate's guarded
// evidence builtin, whose refusal is the floor's refused). An unmet check whose record is a pass on
// a merge (passOnMerge) is stale too; with any check unmet no evidence is read. No required check:
// met.
export async function readFloor(
  jobs: JobStore, job: Job, required: readonly RequiredCheck[], workspace: Partial<Pick<Workspace, 'testCommand' | 'e2eCommand'>> | undefined,
  evidenceOf: (checks: CommandCheck[]) => Promise<EvidenceCheck | { status: 'refused'; classic: { code: string; message: string } }> = (checks) => checkCommandEvidence(jobs, job, checks),
): Promise<Floor> {
  const iteration = await iterationTree(jobs, job);
  const commandOf = (check: Check): string | undefined => (check === 'e2e' ? workspace?.e2eCommand : workspace?.testCommand);
  const checks = await Promise.all(required.map(({ check }) => pinnedCheck(jobs, job, check, iteration, commandOf(check), pinOf(job))));
  const unmet = checks.flatMap((check, index) => (check.floorEligible ? [] : [`${required[index]!.id}: ${check.reason ?? check.disposition}`]));
  if (unmet.length > 0) {
    const onMerge = await Promise.all(required.map(async ({ check }, index) => !checks[index]!.floorEligible && passOnMerge(await readRecord(jobs, job, check), commandOf(check), job, iteration.tree)));
    return { met: false, unmet, noEvidence: [], stale: required.filter((_, index) => onMerge[index]) };
  }
  const evidence = checks.length > 0 ? await evidenceOf(checks) : undefined;
  if (evidence?.status === 'refused') {
    return { met: false, unmet: [], noEvidence: [], stale: [], refused: evidence.classic };
  }
  return evidence === undefined || evidence.status === 'pass' ? { met: true } : { met: false, unmet: [], noEvidence: evidence.missing.map((index) => required[index]!), stale: [] };
}

// What a Retry at the quality floor's stop runs again, the same for the stop's message and for the
// Retry (floorRetry): when every unmet required check is a pass on a merge that does not meet the
// floor (stale), the first of those; when every required check meets the floor but some cite no readable
// evidence, the first of those. Either goes with MR preparation's stock edge retry_<check>_unavailable
// (src/workflow-graph.ts's STOCK_EDGES, which every workflow frozen from the classic template
// declares) and that edge node's last completed attempt, which planned the check. Else why not.
export function floorRetryTarget(
  snapshot: Pick<VerifiedSnapshot['payload'], 'template_id' | 'workflow'>, checkpoint: WorkflowCheckpointV1, floor: Floor, handler: (stepId: string) => string | undefined,
): { id: string; check: Check; edgeIndex: number; earlier: WorkflowResult } | string {
  if (floor.met) {
    return 'the floor is met now';
  }
  const rerun = floor.unmet.length > 0 ? (floor.stale.length === floor.unmet.length ? floor.stale : []) : floor.noEvidence;
  if (rerun.length === 0) {
    return `the floor is not met (${floor.unmet.join('; ')})`;
  }
  const { id, check } = rerun[0]!;
  const transitions = snapshot.workflow.transitions ?? [];
  const edgeIndex = transitions.findIndex((transition) => transition.id === `retry_${check}_unavailable` && isStockTransition(snapshot.template_id, transition));
  const earlier = edgeIndex < 0 ? undefined : checkpoint.results[transitions[edgeIndex]!.from.node];
  const planned = earlier === undefined ? [] : checkpoint.joins?.[earlier.attempt]?.plan.childIds ?? [];
  return earlier === undefined || !planned.some((childId) => handler(childId) === check) ? `the workflow does not run ${id} again from MR preparation` : { id, check, edgeIndex, earlier };
}

// A Retry at the quality floor's stop, routed on the workflow: the job stopped at the evidence step
// (the cursor's attempt completed at needs_human there), the floor read again (readFloor) and its
// check without evidence, or with its pass only on a merge, run again through its stock edge
// (floorRetryTarget; MR preparation then runs the tests on the job's worktree:
// GateAnswer.onWorktree), matched on the last
// attempt of the edge's node (MR preparation) as if that check could not run there
// (src/workflow-evaluator.ts's evaluateCommand, from). The decision's source is the cursor's position. Refused (invalid_state) otherwise, before
// anything is written: the Retry never goes to the classic handler, which would pin the run.
// settings: the workspace's commands as the registry holds them now.
export async function floorRetry(
  jobs: JobStore, job: Job, snapshot: Pick<VerifiedSnapshot['payload'], 'template_id' | 'workflow' | 'required_check_ids'>, checkpoint: WorkflowCheckpointV1,
  settings: { resolve?: (name: string) => Promise<Partial<Pick<Workspace, 'testCommand' | 'e2eCommand'>>> }, context: WorkflowContext, handler: (stepId: string) => string | undefined,
): Promise<{ kind: 'decision'; decision: WorkflowDecision }> {
  const refuse = (why: string): FactoryError => new FactoryError('invalid_state', `sf retry at the quality floor runs the checks again only when a check's evidence is missing or its pass is on the merge with the target; ${why}.`);
  const workspace = await settings.resolve?.(job.workspace).catch(() => undefined);
  const position = positionOf(checkpoint);
  const here = checkpoint.results[position.stepId];
  if (handler(position.stepId) !== 'evidence' || position.attempt === null || here?.attempt !== position.attempt || here.status !== 'needs_human') {
    throw refuse('the job is not stopped at the quality floor');
  }
  const target = floorRetryTarget(snapshot, checkpoint, await readFloor(jobs, job, requiredChecks(snapshot, handler), workspace), handler);
  if (typeof target === 'string') {
    throw refuse(target);
  }
  const { id, check, edgeIndex, earlier } = target;
  const facts = { ...context.facts, tests_unavailable: check === 'tests', e2e_unavailable: check === 'e2e' };
  const evaluated = evaluateCommand(snapshot.workflow, position, 'retry', { ...context, facts }, { ...earlier, status: 'needs_human', findings: [] });
  const rule = evaluated.kind === 'decision' && evaluated.decision.kind === 'retry' ? evaluated.decision.rule : undefined;
  if (evaluated.kind !== 'decision' || rule?.kind !== 'edge' || rule.edgeIndex !== edgeIndex) {
    throw refuse(`the workflow does not run ${id} again from MR preparation`);
  }
  return evaluated;
}

// Whether a command is the Retry at the quality floor's stop (WorkflowRecovery.command routes it with
// floorRetry); refused (invalid_state) when the run cannot route it (routable false: no checkpoint,
// a pinned one, no Retry edge declared), since the classic Retry would pin the run.
export function floorRetryAsked(job: Job, kind: string, routable: boolean): boolean {
  const asked = kind === 'retry' && job.state === 'needs_human' && job.error?.code === FLOOR_UNMET;
  if (asked && !routable) {
    throw new FactoryError('invalid_state', 'sf retry at the quality floor runs the checks again on the workflow, and this run cannot route it; tell the Implementer what to do, or abort the job.');
  }
  return asked;
}

// The snapshot's required checks the quality floor reads: each whose step runs the tests or the e2e command.
export function requiredChecks(snapshot: Pick<VerifiedSnapshot['payload'], 'required_check_ids'>, handler: (stepId: string) => string | undefined): RequiredCheck[] {
  return snapshot.required_check_ids.flatMap((id) => {
    const check = typeof id === 'string' ? handler(id) : undefined;
    return check === 'tests' || check === 'e2e' ? [{ id: id as string, check }] : [];
  });
}

// The check a workflow Retry's stock continuation runs again: an e2e_unavailable stop's, or the
// quality floor's taken through retry_e2e_unavailable, the e2e; any other Retry's the tests;
// undefined for a continuation of another command.
export function retriedOf(record: ContinuationRecord): Check | undefined {
  if (record.action !== 'retry') {
    return undefined;
  }
  const decision = record.route === 'workflow' ? record.decision : undefined;
  const rule = decision?.kind === 'advance' || decision?.kind === 'back' || decision?.kind === 'retry' ? decision.rule : undefined;
  return record.original_stop.code === 'e2e_unavailable' || (rule?.kind === 'edge' && rule.edgeId === 'retry_e2e_unavailable') ? 'e2e' : 'tests';
}

// The preparation a workflow continuation re-enters MR preparation from (carryProvedChecks' before):
// its decision's source attempt's join; for the quality floor's Retry, whose source is the evidence
// step, the join of the destination node's last completed attempt before attempt (the destination).
export function continuedFrom(checkpoint: WorkflowCheckpointV1, record: Extract<ContinuationRecord, { route: 'workflow' }>, attempt: string): JoinRecord | undefined {
  const source = record.decision.source.attempt;
  const earlier = record.original_stop.code === FLOOR_UNMET ? checkpoint.results[checkpoint.position.stepId]?.attempt : undefined;
  return source === null ? undefined : checkpoint.joins?.[source] ?? (earlier === undefined || earlier === attempt ? undefined : checkpoint.joins?.[earlier]);
}

// MR preparation re-entered by a check's stock continuation (an Accept over a proved failure, a
// Retry) at its destination attempt: each planned child whose check the iteration's record already
// proves (pinnedCheck against pin, the target this preparation selected and the job's base: a pass
// of its own run, a reuse on the same tree and command, a pass on the merge into that target, the
// user's Accept over the named failure) completes at once with the result the earlier attempt
// (before: the source attempt's join) bound, as the classic step skips it; a Retry's own check
// (retried) never does, nor a pass on another merge (stale: MR preparation runs it again). handler:
// a child's action handler. evidenced: nor a check without a readable evidence file of its own, which
// the quality floor would not take (checkCommandEvidence). Returns the checkpoint as it is after.
export async function carryProvedChecks(
  jobs: JobStore, job: Job, workspace: Partial<Pick<Workspace, 'testCommand' | 'e2eCommand'>> | undefined, store: WorkflowCheckpointStore, checkpoint: WorkflowCheckpointV1,
  attempt: string, before: JoinRecord | undefined, handler: (childId: string) => string | undefined, retried: 'tests' | 'e2e' | undefined, pin: Pin = pinOf(job), evidenced = false,
): Promise<WorkflowCheckpointV1> {
  const join = checkpoint.joins![attempt]!;
  const iteration = await iterationTree(jobs, job);
  let current = checkpoint;
  for (const childId of join.plan.childIds) {
    const check = handler(childId);
    const earlier = before?.childAttempts[childId] === undefined ? undefined : checkpoint.attempts[before.childAttempts[childId]!];
    if ((check !== 'tests' && check !== 'e2e') || check === retried || earlier?.resultRef === undefined || earlier.adapterAttempt === undefined) {
      continue;
    }
    const proved = await pinnedCheck(jobs, job, check, iteration, check === 'e2e' ? workspace?.e2eCommand : workspace?.testCommand, pin);
    if (proved.result?.status !== 'pass' || proved.attempt?.attempt !== earlier.adapterAttempt || (evidenced && (await checkCommandEvidence(jobs, job, [proved])).status !== 'pass')) {
      continue;
    }
    const child = join.childAttempts[childId]!;
    await store.bindResult(child, { adapterAttempt: earlier.adapterAttempt, resultRef: earlier.resultRef, ...(earlier.sourceRef !== undefined ? { sourceRef: earlier.sourceRef } : {}) });
    current = await store.completeChild(attempt, { stepId: childId, attempt: child, status: 'pass', findings: [] }, [], {});
  }
  return current;
}

// The check a workflow Retry asked to run again in the cursor's preparation attempt (its stock
// continuation's destination: a tests_unavailable Retry's tests, an e2e_unavailable one's e2e, the
// quality floor's its check without evidence: retriedOf) while
// that check's child is not completed, its new result not bound yet: a replay of the preparation
// (MrPart.replayPreparation) runs it again too, whatever the iteration's record says. So does a check
// whose after hook's hold a Retry replaced (src/execution/workflow-guarded-retry.ts): its child not
// completed while an interrupted attempt of it, begun no earlier than the join's attempt, has its
// original staged; its record is a pass, which its new attempt must not take over.
export function retriedCheck(checkpoint: WorkflowCheckpointV1 | undefined): 'tests' | 'e2e' | undefined {
  const attempt = checkpoint?.position.attempt ?? null;
  const record = attempt === null ? undefined : Object.values(checkpoint!.continuations ?? {}).find((each) => each.action === 'retry' && each.route === 'workflow' && each.destination_attempt === attempt);
  const check = record === undefined ? undefined : retriedOf(record);
  const join = attempt === null ? undefined : checkpoint!.joins?.[attempt];
  const open = (id: 'tests' | 'e2e'): boolean => join?.childAttempts[id] !== undefined && checkpoint!.attempts[join.childAttempts[id]!]?.disposition !== 'completed';
  if (check !== undefined && open(check)) {
    return check;
  }
  const since = attempt === null ? undefined : checkpoint!.attempts[attempt]?.startedAt;
  return (['tests', 'e2e'] as const).find((id) => open(id) && since !== undefined && Object.entries(checkpoint!.attempts).some(([each, held]) => held.stepId === id && held.disposition === 'interrupted'
    && held.startedAt >= since && checkpoint!.hook_results?.[each] !== undefined));
}

// The checks a pickup's replay of the cursor's preparation runs again, fresh, apart from (and beside)
// a workflow Retry's own check: each (tests, then e2e) whose child in the join is not completed while
// the iteration's record already settles it (passed or accepted). Its runner ended after the run
// wrote that record and before its gate completed the child (a stale rerun's pass on the new pin
// among them): a replay that took the record as settled would leave the child, and the join, open;
// one that took the pass over could reuse a record whose proof was never attached. None without such
// a check or a join at the cursor.
export async function interruptedChecks(jobs: JobStore, job: Job, checkpoint: WorkflowCheckpointV1 | undefined): Promise<Check[]> {
  const attempt = checkpoint?.position.attempt ?? null;
  const join = attempt === null ? undefined : checkpoint!.joins?.[attempt];
  const found: Check[] = [];
  for (const check of ['tests', 'e2e'] as const) {
    const child = join?.childAttempts[check];
    const outcome = child === undefined || checkpoint!.attempts[child]?.disposition === 'completed' ? undefined : (await readRecord(jobs, job, check))?.outcome;
    if (outcome === 'passed' || outcome === 'accepted_failing') {
      found.push(check);
    }
  }
  return found;
}

// MR preparation from its command steps on: the test command's run unless the iteration's tests are
// settled (passed or accepted), its pass going on to the e2e step; the e2e command's run unless none
// is configured or the iteration's e2e is settled, its pass going on to context.passed (the MR text
// turn); with neither to run, context.passed at once. context.retried: a workflow Retry's check, run
// even when the iteration's record settles it (an Accept over its unavailable run), the test run
// taking over no earlier pass (fresh): only its own new result earns credit. context.onWorktree: the
// quality floor's Retry, whose test run goes on the job's worktree, never on the merge with the
// target (TestsContext.onWorktree). settings: the workspace's commands as the
// caller resolved them (the registry now, else the workspace in hand); workspace: the one the first
// step to run is started with (the test run, else the e2e run or context.passed). context.admit: the
// budget's final admission of each command launch, the test run's and the e2e run's alike, a retry's
// and a continuation's included (src/execution/workflow-stock-launch.ts's admittedLaunch): refused,
// that launch does not start (its stop is published); absent, every launch goes on. context.stale
// (staleCheck, preparationStale): whether a check's record is a pass on another merge than the job's
// pin, or one of the tests on the base a part leaves; such a record settles nothing, so the check runs (once per preparation, as any unsettled check), not
// fresh: a pass on the same tree and command may still be taken over, recorded for the new pin.
// context.rerun (interruptedChecks): checks run again, fresh, whatever their record says, beside
// context.retried (both a pickup's interrupted tests and a pending e2e Retry run). context.recovered:
// the job's branch is recovered on the workflow engine (recoversOnWorkflow): its unsettled tests run
// fresh, since a pass from before the failed merge check proves nothing for the recovered iteration.
export async function continueCommandChecks(
  tests: Pick<TestStep, 'start' | 'settled'>, e2e: Pick<E2eStep, 'start' | 'settled'>,
  job: Job, workspace: Workspace,
  settings: Pick<Workspace, 'testCommand' | 'e2eCommand' | 'e2ePorts'>,
  context: Omit<TestsContext, 'fresh'> & { retried?: 'tests' | 'e2e'; rerun?: readonly Check[]; admit?: (job: Job, handler: 'tests' | 'e2e') => Promise<boolean>; stale?: (job: Job, check: Check) => Promise<boolean>; recovered?: boolean },
): Promise<void> {
  const { testCommand: command, e2eCommand, e2ePorts = [] } = settings;
  const { attempts, passed, retried, onWorktree } = context;
  const forced = (check: Check): boolean => retried === check || context.rerun?.includes(check) === true;
  const admitted = (current: Job, handler: 'tests' | 'e2e'): Promise<boolean> => context.admit?.(current, handler) ?? Promise.resolve(true);
  const settled = async (step: Pick<TestStep, 'settled'>, current: Job, check: Check): Promise<boolean> => (await step.settled(current)) && !(await context.stale?.(current, check));
  const afterTests = async (current: Job, at: Workspace): Promise<void> => (e2eCommand !== undefined && (forced('e2e') || !(await settled(e2e, current, 'e2e')))
    ? ((await admitted(current, 'e2e')) ? e2e.start(current, at, { command: e2eCommand, ports: e2ePorts }, { attempts, passed }) : undefined)
    : passed(current, at));
  if (command !== undefined && (forced('tests') || !(await settled(tests, job, 'tests')))) {
    if (await admitted(job, 'tests')) {
      tests.start(job, workspace, command, { attempts, passed: afterTests, ...(forced('tests') || context.recovered === true ? { fresh: true } : {}), ...(onWorktree === true ? { onWorktree: true } : {}) });
    }
    return;
  }
  await afterTests(job, workspace);
}
