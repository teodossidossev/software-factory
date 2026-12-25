// The Task check: before Start, a fresh, read-only Agent SDK query() reads the Task file, the
// Task files it builds on (builds_on, src/builds-on.ts) and the repository only, and says whether an
// Implementer could build it without a design decision of its own. It runs in a temporary detached
// worktree of the work checkout at the Task's base or at the prepared commit of the ticket it builds
// on, which has no .software-factory folder, and a PreToolUse hook refuses every Read, Grep or Glob
// that reaches outside that worktree and every other tool but the SDK's StructuredOutput. Its prompt holds the repository's and the user's
// coding rules read at the checkout's commit (src/rules-docs.ts), the list of the workspace's
// decision documents in that checkout (src/decisions.ts; prompt: src/prompts.ts), the Task files it builds on
// that are not merged (none when it reads such a prepared commit) and the Task file, and nothing of the Context owner's conversation, the jobs or the ledger; its output is a paraphrase first, then
// findings, the files it expects to change and a verdict. A check is stored by the sha256 that folds the Task file's images and
// chain in (taskCheckSha256), and counts while what it read of the ticket it builds on holds (CheckStore.read), under the state directory, never in the work checkout. It only advises: nothing here starts, refuses or changes
// a job. By default a Task not written by ChatGPT's write_task is read by Codex too, at the same time in the
// same checkout (src/task-check-codex.ts), and the record holds both checks; the workspace's plan check
// policy (src/task-check-settings.ts, read afresh at every launch) may instead select Claude alone,
// Codex alone (Codex's check is then the record's primary, in Claude's place) or both. The workspace's own
// steps read the Task at the same time, each in a session of its own (src/plan-steps.ts). The checked Task text
// is kept beside its record, and an automatic re-check of a revised not_ready Task may start from the
// previous check's findings and the Task file's diff (a follow-up: followUpPlan, runTaskCheck).
import { createHash, randomUUID } from 'node:crypto';
import { renameSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { SandboxSettings, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { writeFileAtomic } from './atomic.js';
import { type BuildsOnRecord, buildsOnChain, buildsOnHolds, buildsOnTarget, chainLines, checkChain, type PreparedPoint, preparedPoint } from './builds-on.js';
import { attachmentReferences, imageHashes, type ImageRef, type ResolvedImage, resolveImages, writeImages } from './attachments.js';
import type { ReviewEffort } from './config.js';
import { taskStartBranch } from './continues.js';
import { type DecisionDocs, workspaceDecisionDocs } from './decisions.js';
import { FactoryError } from './errors.js';
import { tmpRoots } from './host-tmp.js';
import { Redactor } from './redact.js';
import { runGit } from './git.js';
import { resolveTarget } from './mr.js';
import { norms } from './norms.js';
import { checkPrompt } from './prompts.js';
import type { Workspace } from './registry.js';
import { runStructuredSession, SEVERITIES } from './review.js';
import { collectRules } from './rules-docs.js';
import { pathDenials, prepareTaskChecksDir, TASK_CHECK_DIR_UNSAFE } from './sandbox-denials.js';
import type { ClaudeAttemptUsage } from './claude-usage.js';
import { checkSkills, type SkillList } from './planning-skills.js';
import type { SkillNames } from './skills.js';
import { checkAttempt, commitCheck, removedAfter } from './task-check-attempt.js';
import { checkDeniedRules, cutOutsideLinks, guardHooks } from './task-check-guard.js';
import { BOTH_REASON, type CodexCheck, codexCheckDue, codexCheckLines, type CodexCheckSettings, runCodexCheck } from './task-check-codex.js';
import { movedIntoScope, scopeGlobs } from './task-check-recheck.js';
import { type CheckSettings, POLICY_INVALID, policyProblem, resolveTaskCheckPolicy, type TaskCheckExecutor, type TaskCheckPolicy, withPolicy } from './task-check-settings.js';
import type { GateTokens } from './jobs.js';
import type * as z from 'zod/v4';
import { joinPlanSteps, ownFindings, type PlanStep, type PlanStepLine, planStepLines, type PlanStepRecord, type PlanStepRun, preparePlanSteps, printedSteps, readPlan } from './plan-steps.js';
import {
  changedLineCount, type CheckFinding, type CheckOutput, checkOutput, CHECK_SCHEMA, checkSchemas, type CheckSummary, checkSummary, checkVerdict, type Estimated, FOLLOW_UP_MAX_CHANGED, type FollowUpOutput, lineCount, type PointsProposal,
  type PreviousAnswer, POINTS_INSTRUCTION, primaryLabel, proposalFor, proposalLines, proposalOf, proposalSource, recordCounts, recordVerdict, settleCheck, startNote,
} from './task-check-output.js';
import { ARCHIVE_DIR, checkNeed, isDraft, parseFrontMatter, readTask, TASK_DIR, taskDiff, TICKET_DESCRIPTION, TICKET_PATTERN } from './task-file.js';
import { addDetachedWorktree, removeWorktree } from './worktree.js';
import { type LookReads, lookTask, lookWorkspace } from './queue-reads.js';
import { shared } from './setup-reads.js';

// The output schemas, the verdict of a record, the settling of an output, the counts, the board's summary,
// the follow-up's diff limit and the points proposal (src/task-check-output.ts).
export {
  CHECK_SCHEMA, changedLineCount, checkFile, checkFinding, checkOutput, checkSummary, checkVerdict, FILE_ACTIONS, FINDING_KIND_DEFINITIONS, FINDING_KINDS, FOLLOW_UP_MAX_CHANGED, FOLLOW_UP_SCHEMA, followUpFinding, followUpOutput,
  openPrevious, PREVIOUS_STATUSES, previousAnswer, primaryLabel, recordCounts, recordVerdict, scopeFindings, settleCheck, severityCounts, startNote,
} from './task-check-output.js';
export type { CheckFinding, CheckOutput, CheckSummary, CheckVerdict, FindingKind, FollowUpOutput, PointsProposal, PreviousAnswer } from './task-check-output.js';

// The sha256 of a Task file's text (UTF-8), as write_task reports it.
export const taskSha256 = (task: string): string => createHash('sha256').update(task, 'utf8').digest('hex');
// The sha256 a check of a Task file is stored and found by: taskSha256 of the text when
// it refers to no image and builds on nothing; otherwise the sha256 of the text, a newline and the sorted
// "<name>:<sha256>" lines of its referenced images ("<name>:missing" for one that cannot be read),
// then the lines of its builds_on chain in order (chainLines), so a changed image or a changed Task
// file in the chain makes the check stale.
export function taskCheckSha256(task: string, images: ReadonlyArray<{ name: string; sha256: string }>, chain: readonly string[] = []): string {
  if (images.length === 0 && chain.length === 0) {
    return taskSha256(task);
  }
  const lines = [...images.map((image) => `${image.name}:${image.sha256}`).sort(), ...chain];
  return createHash('sha256').update(`${task}\n${lines.join('\n')}`, 'utf8').digest('hex');
}

// The folder of a ticket's images in the work checkout; under archive/ for an archived Task file.
const imagesDir = (workspace: Workspace, ticket: string, archived = false): string =>
  join(workspace.workCheckout, TASK_DIR, ...(archived ? [ARCHIVE_DIR] : []), ticket);

// taskCheckSha256 of a Task text with its referenced images as they are in the folder now and the
// Task files of its builds_on chain as they are now.
export async function currentCheckSha256(workspace: Workspace, ticket: string, task: string, archived = false): Promise<string> {
  const references = attachmentReferences(ticket, task);
  const images = references.length === 0 ? [] : await imageHashes(imagesDir(workspace, ticket, archived), references);
  return taskCheckSha256(task, images, chainLines(await buildsOnChain(workspace, ticket, task)));
}

// The name of a check's file: the first 16 hex of the Task file's sha256.
export const checkId = (sha256: string): string => sha256.slice(0, 16);

// A stored check, by the sha256 that folds the Task file's images and builds_on chain in: the primary
// check's output (null when it failed) or its redacted error, the commit it read: the Task's base, or the
// prepared commit of the ticket it builds on (null when it failed before), the primary's executor, model and effort, the cost and the times. ok checks
// have a verdict (its session's skills: SkillNames, the leading checker's list; none without one); a failed one never counts as ready.
// builds_on: how the session's prompt used each Task file of the chain, when the Task has one; for a
// check that read the prepared commit of the ticket its Task builds on, that one entry (prepared,
// with the commit), on every record of it.
export interface CheckRecord extends SkillNames {
  workspace: string;
  ticket: string;
  sha256: string;
  builds_on?: BuildsOnRecord[];
  commit: string | null;
  status: 'checked' | 'failed';
  output: CheckOutput | null;
  error: string | null;
  // Who made the primary check (the workspace's plan check policy, src/task-check-settings.ts):
  // claude, or codex when the workspace selects Codex alone; an older record has none and is Claude's.
  executor?: PrimaryExecutor;
  // The primary's model: Claude's as its session reported it, else the configured one; Codex's as its
  // run's settings read it; null when unknown. effort: the primary's configured effort (Claude's) or
  // the reasoning effort its run read (Codex's), null when none; absent on an older record (unknown).
  model: string | null;
  effort?: string | null;
  // The Claude USD the check spent (the SDK's estimate; null when a Claude check failed before it was
  // measured); 0 for a check of Codex alone, whose measure is codex_tokens; with own_steps, theirs added.
  cost_usd: number | null;
  codex_tokens?: GateTokens;
  started_at: string;
  ended_at: string;
  // The supplemental Codex check of the same run beside Claude's (src/task-check-codex.ts), when it
  // was due or the workspace selects both: absent when Codex did not check beside Claude.
  codex?: CodexCheck;
  // How the Claude check ran: full, or follow_up of the previous check (see runTaskCheck), with that
  // record's sha256 and, once its session answered, its answer on each previous finding. A record
  // without mode counts as full.
  mode?: CheckMode;
  follow_up_of?: string;
  previous?: PreviousAnswer[];
  // The points a successful Claude check proposes for an unpointed Task (src/task-check-output.ts).
  points_proposal?: PointsProposal;
  // The workspace's steps that read the plan beside the check (src/plan-steps.ts), when one ran. The
  // findings of those with findings: fix are also the last of output.findings, and cost_usd has theirs in it.
  own_steps?: PlanStepRecord[];
}

export type CheckMode = 'full' | 'follow_up';

// Who makes a record's primary check.
export type PrimaryExecutor = 'claude' | 'codex';
// The primary executor of a record as read: codex, or claude for none (an older record) or any other value.
export const primaryOf = (record: Pick<CheckRecord, 'executor'>): PrimaryExecutor => (record.executor === 'codex' ? 'codex' : 'claude');

// One check's record and the Task text it checked (runTaskCheck), stored together (CheckStore.write);
// what its Claude sessions measured, its own and its steps' (absent: never launched); launched: a Codex
// process of it or a session of a step was launched (a check of Codex alone has no Claude usage); cancelled: its signal had aborted by its
// end; cleanupFailure: its checkout could not be removed once the record was built (commitCheck).
export interface CheckRun {
  record: CheckRecord;
  task: string;
  usage?: ClaudeAttemptUsage | null;
  launched?: true;
  cancelled?: true;
  cleanupFailure?: { cause: unknown };
}

// <state>/checks/<ws>/<ticket>/<sha256, first 16 hex>.json, and the checked Task text beside it in
// <sha256, first 16 hex>.task.md (0600), read by the next check of the ticket (a follow-up's diff).
export class CheckStore {
  readonly root: string;
  readonly #stateDir: string;

  constructor(stateDir: string) {
    this.root = join(stateDir, 'checks');
    this.#stateDir = stateDir;
  }

  #dir(workspace: string, ticket: string): string {
    if (!TICKET_PATTERN.test(ticket)) {
      throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
    }
    return join(this.root, workspace, ticket);
  }

  path(workspace: string, ticket: string, sha256: string): string {
    return join(this.#dir(workspace, ticket), `${checkId(sha256)}.json`);
  }

  // The path of the Task text a check read, beside its record.
  taskPath(workspace: string, ticket: string, sha256: string): string {
    return join(this.#dir(workspace, ticket), `${checkId(sha256)}.task.md`);
  }

  // The record and, when given, the Task text it checked (task, written first).
  async write(record: CheckRecord, task?: string): Promise<string> {
    const path = this.path(record.workspace, record.ticket, record.sha256);
    await mkdir(this.#dir(record.workspace, record.ticket), { recursive: true, mode: 0o700 });
    if (task !== undefined) {
      await writeFileAtomic(this.taskPath(record.workspace, record.ticket, record.sha256), Buffer.from(task, 'utf8'));
    }
    await writeFileAtomic(path, Buffer.from(`${JSON.stringify(record, null, 2)}\n`));
    return path;
  }

  // The record of an automatic check and the Task text it checked (task, when given), unless signal
  // aborts first: complete temp files are written, then signal is looked at and the files renamed
  // into place in one synchronous step, so a cancel either comes before the commit (nothing stored,
  // the temp files go) or after it (the run had ended). Returns the path, or undefined when cancelled.
  async writeUnless(record: CheckRecord, signal: AbortSignal, task?: string): Promise<string | undefined> {
    const path = this.path(record.workspace, record.ticket, record.sha256);
    if (signal.aborted) {
      return undefined;
    }
    await mkdir(this.#dir(record.workspace, record.ticket), { recursive: true, mode: 0o700 });
    const files: Array<{ temp: string; target: string; text: string }> = [
      ...(task === undefined ? [] : [{ target: this.taskPath(record.workspace, record.ticket, record.sha256), text: task }]),
      { target: path, text: `${JSON.stringify(record, null, 2)}\n` },
    ].map((file) => ({ ...file, temp: `${file.target}.${randomUUID()}.tmp` }));
    try {
      for (const file of files) {
        const handle = await open(file.temp, 'wx', 0o600);
        try {
          await handle.writeFile(file.text);
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
      // No await between the look at signal and the renames: no cancel can come in between.
      if (signal.aborted) {
        return undefined;
      }
      for (const file of files) {
        renameSync(file.temp, file.target);
      }
      return path;
    } finally {
      for (const file of files) {
        rmSync(file.temp, { force: true });
      }
    }
  }

  // The Task text the record's check read, or undefined when it was not kept.
  async checkedTask(record: Pick<CheckRecord, 'workspace' | 'ticket' | 'sha256'>): Promise<string | undefined> {
    try {
      return await readFile(this.taskPath(record.workspace, record.ticket, record.sha256), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  }

  // The check of the Task file with this sha256 while it counts (holds), or undefined.
  async read(workspace: string, ticket: string, sha256: string): Promise<CheckRecord | undefined> {
    const record = await readRecord(this.path(workspace, ticket, sha256));
    return record?.sha256 === sha256 && (await this.holds(record)) ? record : undefined;
  }

  // read, once per look by the record's path through a look's shared reads (none: read afresh).
  async readShared(workspace: string, ticket: string, sha256: string, reads: LookReads): Promise<CheckRecord | undefined> {
    return shared(reads, `check:${this.path(workspace, ticket, sha256)}`, () => this.read(workspace, ticket, sha256));
  }

  // Whether the record still counts for its Task file's version: what its check read of the ticket
  // its Task builds on is what a check would read now (buildsOnHolds).
  holds(record: CheckRecord): Promise<boolean> {
    return buildsOnHolds(this.#stateDir, record.workspace, record.builds_on);
  }

  // The check that ended last, of any version of the Task file, or undefined.
  async last(workspace: string, ticket: string): Promise<CheckRecord | undefined> {
    return (await this.records(workspace, ticket)).reduce<CheckRecord | undefined>((last, record) => (last === undefined || record.ended_at > last.ended_at ? record : last), undefined);
  }

  // Every stored check of the ticket, over all versions of its Task file (its plan-check rounds and
  // cost), failed ones included, in the order they ended; an unreadable file is left out.
  async records(workspace: string, ticket: string): Promise<CheckRecord[]> {
    let names: string[];
    try {
      names = await readdir(this.#dir(workspace, ticket));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw error;
    }
    const records: CheckRecord[] = [];
    for (const name of names.filter((entry) => /^[0-9a-f]{16}\.json$/.test(entry)).sort()) {
      const record = await readRecord(join(this.#dir(workspace, ticket), name));
      if (record !== undefined) {
        records.push(record);
      }
    }
    return records.sort((a, b) => (a.ended_at < b.ended_at ? -1 : a.ended_at > b.ended_at ? 1 : 0));
  }
}

async function readRecord(path: string): Promise<CheckRecord | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as CheckRecord;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

// The commit of a check that ended, with its unified result, and sf serve's attempts under way (src/task-check-attempt.ts).
export { commitCheck, drainCheckAttempts } from './task-check-attempt.js';

// How a stored check ran, from its mode as read: follow_up, or full for none or any other value.
export const recordMode = (mode: unknown): CheckMode => (mode === 'follow_up' ? 'follow_up' : 'full');

// A skeleton is not checked: the Context owner has not written the Task yet.
export function refuseDraft(ticket: string, task: string): void {
  if (isDraft(task)) {
    throw new FactoryError('task_draft', `${TASK_DIR}/${ticket}.md is a draft: the Context owner has not written the Task yet.`);
  }
}

export interface CheckOptions {
  claudePath: string | undefined;
  sandbox: SandboxSettings | undefined;
  // The review's model (SF_REVIEW_MODEL); undefined uses the user's default.
  model: string | undefined;
  // The review's reasoning effort (SF_REVIEW_EFFORT); undefined passes none.
  effort?: ReviewEffort | undefined;
  // Claude's list of skills (planning.task_check.claude.skills); absent: none. Codex's own is in codex.
  skills?: SkillList;
  // The workspace's steps that read the plan beside the check, those that are on; absent: none.
  steps?: PlanStep[];
  // SF_TASK_CHECK_MAX_TURNS.
  maxTurns: number;
  // SF_RULES_MAX_BYTES.
  rulesMaxBytes: number;
  // The factory's state and config directories: off limits to the checker, with the work
  // checkout's .software-factory folder (the other Task files, the MR texts, the archive).
  stateDir: string;
  configDir: string;
  // The worktree root (SF_WORKTREE_ROOT): every job's worktree is off limits too.
  worktreeRoot: string;
  // The Codex check's settings; absent: no Codex check (SF_TASK_CHECK_CODEX=off, and the workspace
  // selects no Codex).
  codex?: CodexCheckSettings;
  // The gate's Codex settings whatever SF_TASK_CHECK_CODEX says (checkSettings): what withPolicy
  // gives a workspace that selects Codex; absent: codex.
  codexDefaults?: CodexCheckSettings;
  // Who checks (the workspace's policy, withPolicy): claude, codex (Codex alone, its check the
  // record's primary) or both (Claude's primary, Codex's beside it); absent: Claude, with Codex beside
  // it when codex is given and codexCheckDue says so.
  executor?: TaskCheckExecutor;
  // Whether this check may be a follow-up (followUpPlan): SF_TASK_CHECK_FOLLOW_UP=on, and an
  // automatic check (TaskChecks.startAuto); a manual check is always full.
  followUp?: boolean;
  signal?: AbortSignal;
  // Every SDK message of the session, in order; a failing call changes nothing of the outcome.
  onMessage?: (message: SDKMessage) => Promise<void>;
}

// The path guard of the check's session and its worktree's link cut (src/task-check-guard.ts).
export { braceAlternatives, checkDeniedRules, cutOutsideLinks, guardHooks, guardReason, OUTSIDE_LINK_NOTE } from './task-check-guard.js';

// The check's checkout: a detached worktree of the work checkout at the Task's base, or its
// continues (fetched from origin when there is one, as Start does), or at the prepared commit,
// nothing fetched; one the checkout does not have fails (base_not_found). It is made in a new
// directory check-* under the Task checks' parent directory (<tmp>/sf-task-checks-<uid>, which
// every other session denies; an unsafe one fails the check with task_check_dir_unsafe), with its
// symbolic links out of it cut (cutOutsideLinks). remove() takes it away and prunes its registration.
async function checkCheckout(checkout: string, task: string, prepared?: PreparedPoint): Promise<CheckCheckout> {
  const base = taskStartBranch(parseFrontMatter(task));
  if (base === '' || base.startsWith('-') || (await runGit(checkout, ['check-ref-format', '--branch', base])).code !== 0) {
    throw new FactoryError('base_not_found', `The base "${base}" is not a valid branch name.`);
  }
  const { commit } = prepared === undefined ? await resolveTarget(checkout, base) : await buildsOnTarget(checkout, prepared);
  return detachedCheckout(checkout, commit);
}

// A check's checkout: its worktree (root), the commit it holds and its removal.
export type CheckCheckout = { root: string; commit: string; remove: () => Promise<void> };

// A checkout as checkCheckout makes it at the exact commit a stored check read (the plan revision), nothing
// fetched; a commit that is not one (40 or 64 hex) or that the work checkout does not have is commit_not_found.
export async function checkoutAtCommit(checkout: string, commit: string | null): Promise<CheckCheckout> {
  if (commit === null || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit) || (await runGit(checkout, ['cat-file', '-e', `${commit}^{commit}`])).code !== 0) {
    throw new FactoryError('commit_not_found', `The commit the check read (${commit === null ? 'none' : commit.slice(0, 12)}) is not in the work checkout.`);
  }
  return detachedCheckout(checkout, commit);
}

// The detached worktree at commit in a new check-* directory, links out cut; a failed setup removes it.
async function detachedCheckout(checkout: string, commit: string): Promise<CheckCheckout> {
  const dir = await realpath(await mkdtemp(join(await prepareTaskChecksDir(), 'check-')));
  const root = join(dir, 'repo');
  const remove = async (): Promise<void> => {
    const failure = await removeWorktree(checkout, root);
    if (failure !== undefined) {
      console.error(failure);
    }
    await rm(dir, { recursive: true, force: true });
    // A registration whose removal failed goes once its directory is gone.
    await runGit(checkout, ['worktree', 'prune']);
  };
  try {
    await addDetachedWorktree(checkout, root, commit);
    await cutOutsideLinks(root);
  } catch (error) {
    await remove();
    throw error;
  }
  return { root, commit, remove };
}

// What a follow-up check starts from: the previous record, its findings and the diff of the Task
// text it read to the current one.
export interface FollowUpPlan {
  of: CheckRecord;
  findings: CheckFinding[];
  diff: string;
}

// Whether the check of task (its check sha256 folding in chain, the current chainLines; reading the
// checkout at commit) is a follow-up of the ticket's previous check, and what it starts from; undefined
// for a full check. A follow-up only when all of these hold:
// - the newest stored record of the ticket is a completed check (not failed) whose primary is Claude
//   (primaryOf) and that is not ready by its own findings alone, those of its steps left out
//   (ownFindings; a follow-up gets no others), and the Task text it read was kept (CheckStore.checkedTask);
// - that text, with its images as they are now and the current chain lines, gives that record's
//   sha256: the builds_on chain (and the images it refers to) did not change;
// - its commit is commit, or the commits in between touch none of the Task's scope or may_touch
//   paths (movedIntoScope, src/task-check-recheck.ts);
// - the added plus removed lines of the unified diff (taskDiff) are at most FOLLOW_UP_MAX_CHANGED of
//   the old text's lines, and the texts differ;
// - the newest two records are not both follow-ups: after two in a row the next check is full.
// Never throws: anything it cannot read or decide makes the check full.
export async function followUpPlan(store: CheckStore, workspace: Workspace, ticket: string, task: string, chain: readonly string[], commit: string): Promise<FollowUpPlan | undefined> {
  try {
    const records = await store.records(workspace.name, ticket);
    const of = records.at(-1);
    if (of === undefined || primaryOf(of) !== 'claude' || of.status !== 'checked' || of.output === null || of.output.verdict !== 'not_ready') {
      return undefined;
    }
    const findings = ownFindings(of);
    if (of.own_steps !== undefined && checkVerdict(findings) !== 'not_ready') {
      return undefined;
    }
    if (records.length >= 2 && records.slice(-2).every((record) => record.mode === 'follow_up')) {
      return undefined;
    }
    const old = await store.checkedTask(of);
    if (old === undefined) {
      return undefined;
    }
    const references = attachmentReferences(ticket, old);
    const images = references.length === 0 ? [] : await imageHashes(imagesDir(workspace, ticket), references);
    if (taskCheckSha256(old, images, chain) !== of.sha256) {
      return undefined;
    }
    const fields = parseFrontMatter(task) ?? new Map<string, string>();
    if (await movedIntoScope(workspace.workCheckout, of.commit, commit, scopeGlobs(fields))) {
      return undefined;
    }
    const diff = await taskDiff(ticket, old, task);
    if (diff === undefined || changedLineCount(diff) > FOLLOW_UP_MAX_CHANGED * lineCount(old)) {
      return undefined;
    }
    return { of, findings, diff };
  } catch (error) {
    console.error(`warning: the Task check of ${workspace.name}/${ticket} is full: its follow-up could not be prepared: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

// The Task's referenced images, read by the factory from the work checkout's folder (sessions may not); one that cannot be used throws.
export async function taskImages(workspace: Workspace, ticket: string, task: string): Promise<ResolvedImage[]> {
  const references = attachmentReferences(ticket, task);
  return references.length === 0 ? [] : resolveImages(imagesDir(workspace, ticket), ticket, references);
}

// The images as read and hashed, written next to a check's checkout (removed with it): a session sees the bytes its sha256 names.
export async function placeImages(root: string, ticket: string, images: readonly ResolvedImage[]): Promise<ImageRef[]> {
  const imageDir = join(dirname(root), 'images');
  await (images.length > 0 ? writeImages(imageDir, images) : undefined);
  return images.map(({ name, alt, type }) => ({ ticket, name, alt, type, path: join(imageDir, name) }));
}

// Runs one check of the given Task text in its own worktree of the work checkout at the Task's
// base, and returns its record with the text it checked, its session's usage (CheckRun) and whether
// options.signal had aborted by its end (every way out, the checkout's removal included). A checkout that cannot be made or a failed
// session is a failed record, its error redacted like a failed review's. The worktree is removed afterwards (removedAfter): a removal
// that fails once the record is built is returned as cleanupFailure; an error of the check itself is thrown, a removal failing beside it only logged.
//
// With options.followUp, the check is a follow-up when followUpPlan says so: its prompt is the full
// prompt with the previous findings and the Task file's diff (checkPrompt), its schema
// FOLLOW_UP_SCHEMA, and every previous finding it keeps open stays in its findings (settleCheck). Its
// tools, model, turns and hooks are a full check's. A Claude session that estimates the Task's points
// (proposalSource claude) gets POINTS_INSTRUCTION after its prompt and the estimating schema of its
// kind (checkSchemas). The Codex check always gets the full prompt and CHECK_SCHEMA. options.steps read the
// whole Task file in every check, a follow-up too; joinPlanSteps puts what they found into the record.
export async function runTaskCheck(workspace: Workspace, ticket: string, task: string, options: CheckOptions): Promise<CheckRun> {
  const run = await checkRecordOf(workspace, ticket, task, options);
  if (options.signal?.aborted !== true) {
    return { ...run, task };
  }
  // A cancelled check proposes no points.
  const { points_proposal: _dropped, ...record } = run.record;
  return { ...run, record, cancelled: true, task };
}

// The Codex settings of a check that selects Codex without any given (a caller without the gate's).
const NO_CODEX: CodexCheckSettings = { gate: { on: false, reason: 'no Codex settings were given' }, model: undefined, timeoutMs: 1, maxTokens: 0 };

async function checkRecordOf(workspace: Workspace, ticket: string, task: string, options: CheckOptions): Promise<Omit<CheckRun, 'task'>> {
  const startedAt = new Date().toISOString();
  // The primary check's executor, and its fields on a record made before it ran: its configured model
  // and effort; a check of Codex alone costs no Claude USD.
  const primary: PrimaryExecutor = options.executor === 'codex' ? 'codex' : 'claude';
  const unrun = primary === 'codex'
    ? { executor: primary, model: options.codex?.model ?? null, effort: options.codex?.effort ?? null, cost_usd: 0 }
    : { executor: primary, model: options.model ?? null, effort: options.effort ?? null, cost_usd: null };
  // The chain of Tasks it builds on, read once from the Task files (never throws).
  const chain = await buildsOnChain(workspace, ticket, task);
  // The prepared commit of the ticket it builds on, which the check reads in place of the chain's
  // Task files, and its entry on every record of the run (never throws).
  const prepared = await preparedPoint(options.stateDir, workspace, task);
  const reading = prepared === undefined ? {} : { builds_on: [{ ticket: prepared.ticket, sha256: chain.tasks[0]?.sha256 ?? null, how: 'prepared', commit: prepared.commit } satisfies BuildsOnRecord] };
  // The referenced images, read by the factory from the work checkout's folder: the
  // session may not read .software-factory/. One that cannot be used fails the check; no session runs.
  const references = attachmentReferences(ticket, task);
  let images: ResolvedImage[];
  try {
    images = await taskImages(workspace, ticket, task);
  } catch (error) {
    const message = error instanceof FactoryError ? error.message : 'The Task file\'s images could not be read.';
    return { record: {
      workspace: workspace.name, ticket, sha256: taskCheckSha256(task, await imageHashes(imagesDir(workspace, ticket), references), chainLines(chain)), ...reading, commit: null, status: 'failed', output: null,
      error: message, ...unrun, started_at: startedAt, ended_at: new Date().toISOString(), mode: 'full',
    } };
  }
  const lines = chainLines(chain);
  // A check that fails before its follow-up was decided is full.
  const fullRecord = { workspace: workspace.name, ticket, sha256: taskCheckSha256(task, images, lines), ...reading, mode: 'full' as CheckMode };
  let checkout: Awaited<ReturnType<typeof checkCheckout>>;
  try {
    checkout = await checkCheckout(workspace.workCheckout, task, prepared);
  } catch (error) {
    const unsafe = error instanceof FactoryError && error.code === TASK_CHECK_DIR_UNSAFE ? `${TASK_CHECK_DIR_UNSAFE}: ` : '';
    const message = `${unsafe}The check could not prepare its checkout: ${error instanceof Error ? error.message : String(error)}`;
    return { record: {
      ...fullRecord, commit: null, status: 'failed', output: null, error: new Redactor({ cwd: workspace.workCheckout }).failure(message.slice(0, 1000)),
      ...unrun, started_at: startedAt, ended_at: new Date().toISOString(),
    } };
  }
  // Whether a Codex process of the check spawned (CheckRun.launched).
  let spawned = false;
  const onSpawn = (): void => {
    spawned = true;
  };
  // The steps' sessions, once they were started (readPlan: never rejects).
  let stepRuns: Promise<PlanStepRun[]> = Promise.resolve([]);
  // The check in its checkout, run below: its usage is taken before the checkout is removed.
  const run = async (): Promise<Omit<CheckRun, 'task'>> => {
    const cwd = checkout.root;
    // A follow-up of the previous check (followUpPlan), when allowed and due and Claude checks first; else full.
    const plan = options.followUp === true && primary === 'claude' ? await followUpPlan(new CheckStore(options.stateDir), workspace, ticket, task, lines, checkout.commit) : undefined;
    const record = plan === undefined ? fullRecord : { ...fullRecord, mode: 'follow_up' as CheckMode, follow_up_of: plan.of.sha256 };
    // Who proposes the Task's points (never throws): the primary check estimates for claude only.
    const source = await proposalSource(workspace.name, options.stateDir, task, ticket);
    const refs = await placeImages(checkout.root, ticket, images);
    const redactor = new Redactor({ cwd });
    // A failed record of the check, with its error, before its session ran.
    const failed = (error: string): Omit<CheckRun, 'task'> => ({ record: {
      ...record, commit: checkout.commit, status: 'failed', output: null, error, ...unrun, started_at: startedAt, ended_at: new Date().toISOString(),
    } });
    // The Task files of the chain not merged yet, for the prompt; a chain that cannot be used fails
    // the check before any session (its message holds ticket keys only). None at a prepared commit.
    const sent = prepared === undefined ? await checkChain(options.stateDir, workspace, ticket, chain) : { chain: [], record: [] };
    if ('error' in sent) {
      return failed(sent.error);
    }
    let rules: string;
    try {
      rules = (await collectRules(workspace.workCheckout, checkout.commit, { workspace: workspace.name, skip: workspace.rulesSkip ?? [], configDir: options.configDir, maxBytes: options.rulesMaxBytes })).block;
    } catch (error) {
      return failed(redactor.failure(`The check could not collect the coding rules: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1000)));
    }
    if (options.signal?.aborted === true) {
      return failed('The check was cancelled.');
    }
    // The paths off limits to every session, but the Task checks' parent directory the check runs in: on top of checkDeniedRules for the tools, and for the sandbox, with the session's
    // temporary folder and the check's own folder (not its siblings) kept. The check's own guard (guardHooks) holds the tools, not the job's.
    // The workspace's decision documents: listed in the check's checkout, at the Task's base.
    let outcome: Awaited<ReturnType<typeof runStructuredSession<Estimated<CheckOutput> | Estimated<FollowUpOutput>>>>;
    // Codex checks beside Claude when the workspace selects both, or by default when it is on
    // (SF_TASK_CHECK_CODEX=auto) and due.
    const due = options.executor === 'both' ? { due: true as const, reason: BOTH_REASON }
      : options.executor !== undefined || options.codex === undefined ? { due: false as const } : await codexCheckDue(options.stateDir, workspace.name, ticket, task);
    // Each checker's skills, read now: its list's, none without one; one of a settings file's list that is not installed fails the check.
    const read = await checkSkills(primary === 'codex' ? [options.codex?.skills] : [options.skills, ...(due.due ? [options.codex?.skills] : [])]);
    if ('error' in read) {
      return failed(read.error);
    }
    const [skills, codexSkills] = [read[0]!, read[1]];
    const steps = await preparePlanSteps(options.steps ?? []);
    if ('error' in steps) {
      return failed(steps.error);
    }
    const signal = options.signal ?? new AbortController().signal;
    // norms never throws: a bad or missing norms.json is the defaults.
    const maxFiles = (await norms(workspace.name, options.configDir)).norms.slice.change_max_files;
    const codexRun = { workspace, root: cwd, images: refs.map((ref) => ref.path), stateDir: options.stateDir, worktreeRoot: options.worktreeRoot, configDir: options.configDir, sandbox: options.sandbox !== undefined, signal, onSpawn };
    // What every Claude session of the check runs with, its own and each step's.
    const session = {
      cwd, claudePath: options.claudePath, sandbox: options.sandbox, model: options.model, effort: options.effort, maxTurns: options.maxTurns,
      pathDenials: async (sessionTmp: string) => ({ ...(await pathDenials({ session: 'task_check', workspace: workspace.name, checkout: workspace.workCheckout, sessionTmp,
        checkFolder: dirname(cwd), stateDir: options.stateDir, worktreeRoot: options.worktreeRoot, configDir: options.configDir })), hooks: undefined }),
      signal, images: refs,
    };
    const guard = async () => ({ deny: checkDeniedRules(workspace.workCheckout, options.stateDir, options.configDir), hooks: guardHooks(cwd, await tmpRoots()) });
    // The workspace's steps start beside the check's own sessions, each with the full prompt but for its
    // own opening and answer; inCheckout waits for them.
    const startSteps = (decisions: DecisionDocs | undefined): void => {
      stepRuns = readPlan(steps, { session, guard, ticket, stateDir: options.stateDir, prompt: (reading, blocks) => checkPrompt(ticket, task, rules, blocks, decisions, sent.chain, prepared, undefined, reading) });
    };
    // Codex alone: its run is the primary check, with the full prompt and, when it estimates the
    // Task's points (source claude), POINTS_INSTRUCTION and the estimating schema; never a follow-up.
    if (primary === 'codex') {
      const decisions = await workspaceDecisionDocs(workspace.name, cwd, options.configDir);
      const fullPrompt = checkPrompt(ticket, task, rules, skills.text, decisions, sent.chain, prepared);
      startSteps(decisions);
      const schemas = checkSchemas(false, source === 'claude');
      const part = await runCodexCheck(source === 'claude' ? `${fullPrompt}${POINTS_INSTRUCTION}` : fullPrompt, options.codex ?? NO_CODEX, {
        ...codexRun, reason: 'the workspace\'s plan check runs Codex', schema: schemas.schema, output: schemas.output as z.ZodType<CheckOutput>, role: 'primary',
      });
      const base = {
        ...record, ...(sent.record.length > 0 ? { builds_on: sent.record } : {}), ...skills.names, commit: checkout.commit, executor: primary, model: part.model, effort: part.reasoning_effort ?? null,
        cost_usd: 0, codex_tokens: part.tokens, started_at: startedAt, ended_at: part.ended_at,
      };
      if (part.status !== 'checked' || part.output === null) {
        return { record: { ...base, status: 'failed', output: null, error: part.error ?? 'The Codex check failed.' } };
      }
      const proposal = proposalOf(source, (part.output as Estimated<CheckOutput>).points_estimate, task, { sha256: record.sha256, ended_at: part.ended_at }, redactor);
      return { record: { ...base, status: 'checked', output: settleCheck(task, part.output, maxFiles), error: null, ...(proposal === undefined ? {} : { points_proposal: proposal }) } };
    }
    // The Codex check beside Claude's, when due; it never throws, and every way out of the block below
    // waits for it, so the checkout outlives it.
    let codex: Promise<CodexCheck> | undefined;
    try {
      const decisions = await workspaceDecisionDocs(workspace.name, cwd, options.configDir);
      // The full prompt, Codex's always, each with its checker's skills; the follow-up's adds the previous
      // findings and the diff; an estimating session's ends with POINTS_INSTRUCTION.
      const promptWith = (blocks: string, previous?: Pick<FollowUpPlan, 'findings' | 'diff'>): string => checkPrompt(ticket, task, rules, blocks, decisions, sent.chain, prepared, previous);
      const chosen = promptWith(skills.text, plan === undefined ? undefined : { findings: plan.findings, diff: plan.diff });
      const prompt = source === 'claude' ? `${chosen}${POINTS_INSTRUCTION}` : chosen;
      startSteps(decisions);
      if (due.due) {
        codex = runCodexCheck(promptWith(codexSkills!.text), options.codex ?? NO_CODEX, { ...codexRun, reason: due.reason, schema: CHECK_SCHEMA, output: checkOutput });
      }
      outcome = await runStructuredSession(prompt, {
        ...session,
        // Every message passes the redactor, so a failure after a withheld read is withheld too.
        onMessage: async (message) => {
          redactor.reviewMessage(message);
          await options.onMessage?.(message);
        },
      }, {
        ...checkSchemas(plan !== undefined, source === 'claude'), noun: 'check', outputNoun: 'output', ...(await guard()),
      });
    } catch (error) {
      await codex;
      // Only the path denials throw (runStructuredSession).
      return failed(redactor.failure(`The check could not build its path denials: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1000)));
    }
    // The Codex part, its output settled by the factory's rules as the Claude check's, with its own skills when a list is in force.
    const part = await codex;
    const codexKey = part === undefined ? {} : { codex: { ...part, ...codexSkills!.names, output: part.output === null ? null : settleCheck(task, part.output, maxFiles) } };
    const base = {
      ...record, ...(sent.record.length > 0 ? { builds_on: sent.record } : {}), ...skills.names, commit: checkout.commit, executor: primary, model: outcome.model ?? options.model ?? null, effort: options.effort ?? null,
      started_at: startedAt, ended_at: outcome.endedAt, ...codexKey,
    };
    const measured = outcome.usage === undefined ? {} : { usage: outcome.usage };
    if (!outcome.ok) {
      return { ...measured, record: { ...base, status: 'failed', output: null, error: redactor.failure(outcome.message), cost_usd: null } };
    }
    const previous = plan !== undefined && 'previous' in outcome.output ? { previous: outcome.output.previous } : {};
    const proposal = proposalOf(source, outcome.output.points_estimate, task, { sha256: record.sha256, ended_at: outcome.endedAt }, redactor);
    return { ...measured, record: {
      ...base, ...previous, status: 'checked', output: settleCheck(task, outcome.output, maxFiles, plan?.findings), error: null, cost_usd: outcome.costUsd, ...(proposal === undefined ? {} : { points_proposal: proposal }),
    } };
  };
  // The check with its steps joined in. Every way out waits for the steps' sessions, so the checkout outlives them.
  const inCheckout = async (): Promise<Omit<CheckRun, 'task'>> => {
    const built = await run().finally(() => stepRuns);
    return joinPlanSteps(spawned ? { ...built, launched: true } : built, await stepRuns);
  };
  return removedAfter(inCheckout, () => checkout.remove());
}

// The current Task file of a ticket and its check sha256 (taskCheckSha256); the archived copy, with
// the images under archive/, when the file was archived; undefined when there is neither. reads: a
// look's shared reads (src/queue-reads.ts): the text and its digest (images, builds_on chain) once.
async function currentTask(workspace: Workspace, ticket: string, reads?: LookReads): Promise<{ text: string; sha256: string } | undefined> {
  for (const archived of [false, true]) {
    try {
      const text = await lookTask(reads, workspace, ticket, archived);
      return { text, sha256: await shared(reads, `digest:${workspace.workCheckout}:${ticket}:${archived}`, () => currentCheckSha256(workspace, ticket, text, archived)) };
    } catch (error) {
      if (!(error instanceof FactoryError) || error.code !== 'task_not_found') {
        throw error;
      }
    }
  }
  return undefined;
}

// The last check of a ticket as the views show it: the record, whether it is stale, the sha256 of
// the current Task file, and check_reason: checkNeed's reason when the current Task file
// has no check and needs none, else null.
export interface CheckView {
  check: CheckRecord | null;
  stale: boolean;
  running: boolean;
  current_sha256: string | null;
  check_reason: string | null;
  // The points proposal of the current Task file's check, when one counts (TaskChecks.view).
  points_proposal?: PointsProposal;
  // Whether each step that reads the plan has read this one (planStepLines), for a caller that asks: absent
  // without a line, while a check runs, and for a plan that is a draft or has no Task file.
  step_lines?: PlanStepLine[];
  // Beside step_lines when check is stale and the plan as it is now has a record: the steps of that record.
  own_steps?: PlanStepRecord[];
}

// The check settings of a Config and of the workspace's plan check policy (src/task-check-settings.ts).
export {
  type CheckGate, checkerWords, type CheckSettings, checkSettings, CHECKS_OFF_REASON, codexSettings, gateReader, manualCheckSettings, POLICY_INVALID, policyOf, policyProblem, resolveTaskCheckPolicy, taskCheckGate,
  type TaskCheckPolicy, withPolicy,
} from './task-check-settings.js';

// The refusal of an automatic check whose workspace turned its automatic checks off meanwhile.
export const CHECKS_OFF = 'task_check_off';

export interface TaskChecksOptions extends CheckSettings {
  resolve: (name: string) => Promise<Workspace>;
  // The workspace's plan check policy, read afresh at every launch (default: resolveTaskCheckPolicy in
  // configDir); a policy that cannot be read refuses the check.
  policy?: (workspace: string) => Promise<TaskCheckPolicy>;
  // Called when a check started by start() or startAuto() has been stored (or has failed to be),
  // or was cancelled: settled.record is the stored record (undefined when none was), settled.auto
  // whether startAuto started it.
  onSettled?: (workspace: string, ticket: string, settled: Settled) => void;
}

// How a check of TaskChecks ended, for onSettled.
export interface Settled {
  record: CheckRecord | undefined;
  auto: boolean;
}

// Who hears of the checks of TaskChecks besides onSettled (the automatic checks).
export interface CheckObserver {
  // A manual check of the ticket (start) was accepted and is about to run.
  manualStart?: (workspace: string, ticket: string) => void;
  // A check of the ticket, manual or automatic, has ended: it no longer counts as running.
  ended?: (workspace: string, ticket: string) => void;
}

// The checks of sf serve: one running per ticket at most, started from the dashboard (start) or by
// the automatic checks (startAuto); the views of the dashboard and the Context owner's
// task_check tool.
export class TaskChecks {
  readonly store: CheckStore;
  readonly #options: TaskChecksOptions;
  readonly #running = new Set<string>();
  readonly #observers: CheckObserver[] = [];

  constructor(options: TaskChecksOptions) {
    this.#options = options;
    this.store = new CheckStore(options.stateDir);
  }

  // Adds an observer of the checks (AutoChecks).
  observe(observer: CheckObserver): void {
    this.#observers.push(observer);
  }

  isRunning(workspace: string, ticket: string): boolean {
    return this.#running.has(`${workspace}/${ticket}`);
  }

  // Whether a check of any ticket of the workspace runs or is being set up.
  runningIn(workspace: string): boolean {
    return [...this.#running].some((key) => key.startsWith(`${workspace}/`));
  }

  // The checks running or being set up, manual and automatic, by workspace and ticket (sf serve's
  // serve-busy). Read-only: a copy.
  running(): Array<{ workspace: string; ticket: string }> {
    return [...this.#running].map((key) => {
      const slash = key.indexOf('/');
      return { workspace: key.slice(0, slash), ticket: key.slice(slash + 1) };
    });
  }

  // The checks running or being set up, manual and automatic, over every workspace.
  runningCount(): number {
    return this.#running.size;
  }

  // Starts a check of the current Task file and answers at once; the record is stored when it ends.
  // A draft, a missing Task file and a check already running or being set up for the ticket are
  // refused. The observers hear of it first: a pending automatic check of the ticket goes.
  start(name: string, ticket: string): Promise<{ started: true; sha256: string }> {
    return this.#launch(name, ticket, undefined).then(({ started, sha256 }) => ({ started, sha256 }));
  }

  // An automatic check: as start, with signal passed to the check. A check cancelled through signal stores nothing. ended
  // settles with the stored record, or undefined when the check was cancelled or could not be stored. full: never a follow-up
  // (the plan revision's re-checks). expect: the taskSha256 the Task text must have; another is refused (task_changed), unchecked.
  // onRun: awaited with the taskSha256 of the text it checks once the check is set up, before it runs (a throw refuses it).
  startAuto(name: string, ticket: string, signal: AbortSignal, options: { full?: boolean; expect?: string; onRun?: (sha256: string) => Promise<void> } = {}): Promise<{ started: true; sha256: string; ended: Promise<CheckRecord | undefined> }> {
    return this.#launch(name, ticket, signal, options);
  }

  async #launch(name: string, ticket: string, signal: AbortSignal | undefined, { full = false, expect, onRun }: Parameters<TaskChecks['startAuto']>[3] = {}): Promise<{ started: true; sha256: string; ended: Promise<CheckRecord | undefined> }> {
    const key = `${name}/${ticket}`;
    if (this.#running.has(key)) {
      throw new FactoryError('check_running', `A Task check of ${key} is already running.`);
    }
    // Reserved before the first await, so a second start meanwhile is check_running, and tracked for sf serve's shutdown (checkAttempt);
    // released when the setup fails or the check has ended (tracked: once its result is written).
    this.#running.add(key);
    const tracked = checkAttempt({ workspace: name, ticket });
    if (signal === undefined) {
      for (const observer of this.#observers) {
        observer.manualStart?.(name, ticket);
      }
    }
    let workspace: Workspace, task: string, settings: CheckSettings;
    try {
      workspace = await this.#options.resolve(name);
      task = await readTask(workspace, ticket);
      if (expect !== undefined && taskSha256(task) !== expect) throw new FactoryError('task_changed', `The Task file of ${key} is not the text this check was saved for.`);
      refuseDraft(ticket, task);
      settings = await this.#settings(name, signal !== undefined);
      await onRun?.(taskSha256(task));
    } catch (error) {
      void tracked();
      this.#end(key, name, ticket, undefined);
      throw error;
    }
    // A manual check is always full; an automatic one may be a follow-up when the setting allows it, unless asked full.
    const ended = tracked(runTaskCheck(workspace, ticket, task, { ...settings, followUp: settings.followUp === true && signal !== undefined && !full, ...(signal !== undefined ? { signal } : {}) })
      // An automatic check is stored only when no cancel came before the commit (commitCheck).
      .then(async (run) => ((await commitCheck(this.store, run, settings, signal)) === undefined ? undefined : run.record))
      .catch((error: unknown) => {
        console.error(error);
        return undefined;
      })
      .then((record) => {
        this.#end(key, name, ticket, { record, auto: signal !== undefined });
        return record;
      }));
    return { started: true, sha256: await currentCheckSha256(workspace, ticket, task), ended };
  }

  // The settings of a check of the workspace now: its plan check policy read afresh and applied
  // (withPolicy). A policy that cannot be read refuses the check (task_check_policy_invalid, with a
  // safe diagnostic); an automatic check (auto) of a workspace that turned them off meanwhile is
  // refused too (task_check_off). A manual check runs whatever enabled says.
  async #settings(name: string, auto: boolean): Promise<CheckSettings> {
    let policy: TaskCheckPolicy;
    try {
      policy = await this.#policy(name);
    } catch (error) {
      throw new FactoryError(POLICY_INVALID, policyProblem(name, error));
    }
    if (auto && !policy.enabled) {
      throw new FactoryError(CHECKS_OFF, `The automatic plan checks of ${name} are off.`);
    }
    return withPolicy(this.#options, policy);
  }

  // The ticket's check no longer runs: onSettled (when it ran: settled) and the observers hear of it.
  #end(key: string, name: string, ticket: string, settled: Settled | undefined): void {
    this.#running.delete(key);
    if (settled !== undefined) {
      this.#options.onSettled?.(name, ticket, settled);
    }
    for (const observer of this.#observers) {
      observer.ended?.(name, ticket);
    }
  }

  // reads: a look's shared reads (src/queue-reads.ts): the workspace, the Task text and digest, the
  // check records (by path) and whether a record holds, each once per look. steps: with step_lines, for
  // which the settings files are read, and own_steps.
  async view(name: string, ticket: string, reads?: LookReads, { steps = false }: { steps?: boolean } = {}): Promise<CheckView> {
    const workspace = await lookWorkspace(reads, name, this.#options.resolve);
    const current = await currentTask(workspace, ticket, reads);
    const check = (await shared(reads, `checks:${this.store.root}:${name}/${ticket}`, () => this.store.last(name, ticket))) ?? null;
    const holds = (record: CheckRecord): Promise<boolean> => shared(reads, `holds:${this.store.path(name, ticket, record.sha256)}`, () => this.store.holds(record));
    const stale = check !== null && (check.sha256 !== current?.sha256 || !(await holds(check)));
    const stored = (sha256: string): Promise<CheckRecord | undefined> => this.store.readShared(name, ticket, sha256, reads);
    let reason: string | null = null;
    if (current !== undefined && (check === null || stale)) {
      const need = checkNeed(current.text, name);
      if (!need.needed && (await stored(current.sha256)) === undefined) {
        reason = need.reason;
      }
    }
    const proposal = current === undefined ? undefined : await this.#proposal(name, ticket, current.text, await stored(current.sha256));
    // The lines and the steps' findings on the page are of one record: the last check, else the current plan's own.
    const own = !steps || current === undefined ? undefined : stale ? await stored(current.sha256) : check ?? undefined;
    const lines = !steps || current === undefined || isDraft(current.text) ? [] : planStepLines(own, await this.#stepsOn(name));
    const running = this.isRunning(name, ticket);
    return {
      check, stale, running, current_sha256: current?.sha256 ?? null, check_reason: reason, ...(proposal === undefined ? {} : { points_proposal: proposal }),
      ...(running || lines.length === 0 ? {} : { step_lines: lines, ...(stale && own?.own_steps !== undefined ? { own_steps: own.own_steps } : {}) }),
    };
  }

  // The steps that are on in the workspace's settings files now; none while those cannot be read.
  async #stepsOn(name: string): Promise<PlanStep[]> {
    try {
      return (await this.#policy(name)).steps ?? [];
    } catch { // settings that cannot be read: a check says so when it is asked for, and the record's own lines stay
      return [];
    }
  }

  #policy(name: string): Promise<TaskCheckPolicy> {
    return (this.#options.policy ?? ((workspace: string) => resolveTaskCheckPolicy(workspace, this.#options.configDir)))(name);
  }

  // The points proposal of the current Task text's committed check (record: CheckStore.read), while
  // the Task is eligible (proposalFor); undefined otherwise.
  async #proposal(name: string, ticket: string, task: string, record: CheckRecord | undefined): Promise<PointsProposal | undefined> {
    return record?.points_proposal === undefined ? undefined : proposalFor(record, task, await proposalSource(name, this.#options.stateDir, task, ticket));
  }

  // The board's summary of a ticket's last check against its current Task file; not_needed
  // when the view has a check_reason. reads: as for view.
  async summary(name: string, ticket: string, reads?: LookReads): Promise<CheckSummary> {
    const view = await this.view(name, ticket, reads);
    if (view.check_reason !== null) {
      const summary = { state: 'not_needed', check_reason: view.check_reason, stale: false, running: view.running, blockers: 0, majors: 0, nits: 0, ended_at: null } as const;
      return { ...summary, start_note: startNote(summary) };
    }
    // A stale view's check counts as one of another version.
    return checkSummary(view.check ?? undefined, view.stale ? undefined : view.current_sha256 ?? undefined, view.running);
  }

  // The check sha256 of the current Task file (taskCheckSha256) and its check, for task_check;
  // record undefined when this version has none; points_proposal: its proposal that counts (#proposal).
  async current(name: string, ticket: string): Promise<{ sha256: string; record: CheckRecord | undefined; points_proposal?: PointsProposal }> {
    const workspace = await this.#options.resolve(name);
    const task = await readTask(workspace, ticket);
    const sha256 = await currentCheckSha256(workspace, ticket, task);
    const record = await this.store.read(name, ticket, sha256);
    const proposal = await this.#proposal(name, ticket, task, record);
    return { sha256, record, ...(proposal === undefined ? {} : { points_proposal: proposal }) };
  }
}

const indent = (text: string, prefix: string): string[] => text.trimEnd().split(/\r?\n/).map((line) => `${prefix}${line}`);

// A check as sf check-task prints it: who made the primary check, the paraphrase first, the findings by
// severity, the files, the supplemental Codex part when there is one, what the steps that ran say
// (printedSteps), and the record's verdict and counts (recordCounts: a finding both give counted once); a failed check with its error.
export function checkLines(record: CheckRecord): string[] {
  const head = [
    `Task check of ${record.workspace}/${record.ticket} (${TASK_DIR}/${record.ticket}.md, sha256 ${checkId(record.sha256)}), ${primaryLabel(record)}`,
    ...(record.builds_on === undefined ? [] : [`Builds on: ${record.builds_on.map((item) => (item.how === 'prepared' ? `${item.ticket} (prepared ${item.commit.slice(0, 12)})` : `${item.ticket} (${item.how === 'left_out' ? 'left out' : item.how})`)).join(', ')}`]),
  ];
  if (record.status === 'failed' || record.output === null) {
    return [...head, `Check failed: ${record.error ?? 'unknown error'}`, ...printedSteps(record), 'Verdict: failed (a failed check never counts as ready)'];
  }
  const { output } = record;
  const counts = recordCounts(record);
  const lines = [...head, '', 'Paraphrase:', ...indent(output.paraphrase, '  '), '', 'Findings:'];
  for (const severity of SEVERITIES) {
    const items = output.findings.filter((item) => item.severity === severity);
    lines.push(`  ${severity} (${items.length})${items.length === 0 ? ': none' : ':'}`);
    for (const item of items) {
      lines.push(`    - [${item.kind}] ${item.where}: ${item.problem} Expected: ${item.expected}`);
    }
  }
  lines.push('', 'Files:', ...(output.files.length === 0 ? ['  none'] : output.files.map((file) => `  ${file.action} ${file.path}`)));
  lines.push(...codexCheckLines(record.codex), ...proposalLines(record.points_proposal), ...printedSteps(record));
  lines.push('', `Verdict: ${recordVerdict(record) === 'ready' ? 'ready' : 'not ready'} (${counts.blocker} blocker, ${counts.major} major, ${counts.nit} nit)`);
  return lines;
}
