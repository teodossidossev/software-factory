// Check whether an Implementer, or the steps of a workflow without one, can carry out the Task without
// making design decisions.
// The checker reads a temporary checkout and gets plan context through the prompt.
// A saved check follows the Task's text, images, builds_on chain and the files of its own workflow.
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
import { stepsWithoutImplementer, workflowFileLines } from './task-check-flow.js';
import { checkDeniedRules, cutOutsideLinks, guardHooks } from './task-check-guard.js';
import { BOTH_REASON, type CodexCheck, codexCheckDue, codexCheckLines, type CodexCheckSettings, runCodexCheck } from './task-check-codex.js';
import { movedIntoScope, scopeGlobs } from './task-check-recheck.js';
import { type CheckSettings, POLICY_INVALID, policyProblem, resolveTaskCheckPolicy, type TaskCheckExecutor, type TaskCheckPolicy, withPolicy } from './task-check-settings.js';
import type { GateTokens } from './jobs.js';
import { joinPlanSteps, ownFindings, type PlanStep, type PlanStepLine, planStepLines, type PlanStepRecord, type PlanStepRun, preparePlanSteps, printedSteps, readPlan } from './plan-steps.js';
import {
  changedLineCount, type CheckFinding, type CheckOutput, checkOutput, CHECK_SCHEMA, checkSchemas, type CheckSummary, checkSummary, checkVerdict, type Estimated, FOLLOW_UP_MAX_CHANGED, type FollowUpOutput, lineCount, type PointsProposal,
  type PreviousAnswer, POINTS_INSTRUCTION, primaryLabel, proposalFor, proposalLines, proposalOf, proposalSource, recordCounts, recordVerdict, settleCheck, startNote,
} from './task-check-output.js';
import { ARCHIVE_DIR, checkNeed, isDraft, parseFrontMatter, readTask, TASK_DIR, taskDiff, TICKET_DESCRIPTION, TICKET_PATTERN } from './task-file.js';
import { addDetachedWorktree, removeWorktree } from './worktree.js';
import { type LookReads, lookTask, lookWorkspace } from './queue-reads.js';
import { shared } from './setup-reads.js';

export {
  CHECK_SCHEMA, changedLineCount, checkFile, checkFinding, checkOutput, checkSummary, checkVerdict, FILE_ACTIONS, FINDING_KIND_DEFINITIONS, FINDING_KINDS, FOLLOW_UP_MAX_CHANGED, FOLLOW_UP_SCHEMA, followUpFinding, followUpOutput,
  openPrevious, PREVIOUS_STATUSES, previousAnswer, primaryLabel, recordCounts, recordVerdict, scopeFindings, settleCheck, severityCounts, startNote,
} from './task-check-output.js';
export type { CheckFinding, CheckOutput, CheckSummary, CheckVerdict, FindingKind, FollowUpOutput, PointsProposal, PreviousAnswer } from './task-check-output.js';

export const taskSha256 = (task: string): string => createHash('sha256').update(task, 'utf8').digest('hex');
// Keep the text digest for Tasks without images or other lines. Otherwise hash the
// text, then the sorted name:digest image lines and the other lines in their order, the
// builds_on chain before the workflow's files, separated by newlines. Unreadable images
// contribute name:missing.
export function taskCheckSha256(task: string, images: ReadonlyArray<{ name: string; sha256: string }>, others: readonly string[] = []): string {
  if (images.length === 0 && others.length === 0) {
    return taskSha256(task);
  }
  const lines = [...images.map((image) => `${image.name}:${image.sha256}`).sort(), ...others];
  return createHash('sha256').update(`${task}\n${lines.join('\n')}`, 'utf8').digest('hex');
}

const imagesDir = (workspace: Workspace, ticket: string, archived = false): string =>
  join(workspace.workCheckout, TASK_DIR, ...(archived ? [ARCHIVE_DIR] : []), ticket);

export async function currentCheckSha256(workspace: Workspace, ticket: string, task: string, archived = false): Promise<string> {
  const references = attachmentReferences(ticket, task);
  const images = references.length === 0 ? [] : await imageHashes(imagesDir(workspace, ticket, archived), references);
  return taskCheckSha256(task, images, [...chainLines(await buildsOnChain(workspace, ticket, task)), ...(await workflowFileLines(workspace, task))]);
}

// The key of one build's reads names the workspace too: two on one checkout can run different workflows.
export function sharedCheckSha256(reads: LookReads, workspace: Workspace, ticket: string, task: string, archived = false): Promise<string> {
  return shared(reads, `digest:${workspace.name}:${workspace.workCheckout}:${ticket}:${archived}`, () => currentCheckSha256(workspace, ticket, task, archived));
}

export const checkId =(sha256: string): string => sha256.slice(0, 16);

// A prepared builds_on entry belongs on every record of that check, even failures.
// Skill names on the record describe the primary checker.
export interface CheckRecord extends SkillNames {
  workspace: string;
  ticket: string;
  sha256: string;
  builds_on?: BuildsOnRecord[];
  commit: string | null;
  status: 'checked' | 'failed';
  output: CheckOutput | null;
  error: string | null;
  // A missing executor means Claude.
  executor?: PrimaryExecutor;
  // Null model means unknown. Null effort means unset for Claude and unknown for Codex.
  // Absent effort means unknown.
  model: string | null;
  effort?: string | null;
  // Estimated USD for Claude and any plan steps. Null means unmeasured.
  cost_usd: number | null;
  codex_tokens?: GateTokens;
  started_at: string;
  ended_at: string;
  codex?: CodexCheck;
  // A missing mode means full.
  mode?: CheckMode;
  follow_up_of?: string;
  previous?: PreviousAnswer[];
  points_proposal?: PointsProposal;
  // On a successful check, fix step findings also appear at the end of output.findings.
  own_steps?: PlanStepRecord[];
}

export type CheckMode = 'full' | 'follow_up';

export type PrimaryExecutor = 'claude' | 'codex';
export const primaryOf = (record: Pick<CheckRecord, 'executor'>): PrimaryExecutor => (record.executor === 'codex' ? 'codex' : 'claude');

export interface CheckRun {
  record: CheckRecord;
  task: string;
  // Absent if Claude did not launch or Codex was primary. Null means unmeasured.
  usage?: ClaudeAttemptUsage | null;
  launched?: true;
  cancelled?: true;
  cleanupFailure?: { cause: unknown };
}

// Records live at <state>/checks/<workspace>/<ticket>/<first 16 digest digits>.json.
// When saved, the text for a follow-up diff is in the matching 0600 .task.md.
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

  taskPath(workspace: string, ticket: string, sha256: string): string {
    return join(this.#dir(workspace, ticket), `${checkId(sha256)}.task.md`);
  }

  // Write the Task before publishing its record so a follow-up can find the text.
  async write(record: CheckRecord, task?: string): Promise<string> {
    const path = this.path(record.workspace, record.ticket, record.sha256);
    await mkdir(this.#dir(record.workspace, record.ticket), { recursive: true, mode: 0o700 });
    if (task !== undefined) {
      await writeFileAtomic(this.taskPath(record.workspace, record.ticket, record.sha256), Buffer.from(task, 'utf8'));
    }
    await writeFileAtomic(path, Buffer.from(`${JSON.stringify(record, null, 2)}\n`));
    return path;
  }

  // Undefined means cancellation won before the renames.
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
      // Check for cancellation and publish the staged files without yielding.
      // Otherwise a cancel could arrive after the check but before publication.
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

  async read(workspace: string, ticket: string, sha256: string): Promise<CheckRecord | undefined> {
    const record = await readRecord(this.path(workspace, ticket, sha256));
    return record?.sha256 === sha256 && (await this.holds(record)) ? record : undefined;
  }

  // Share the read by path within a single queue view.
  async readShared(workspace: string, ticket: string, sha256: string, reads: LookReads): Promise<CheckRecord | undefined> {
    return shared(reads, `check:${this.path(workspace, ticket, sha256)}`, () => this.read(workspace, ticket, sha256));
  }

  // A check of a prepared dependency is valid only while that same commit is available unmerged.
  holds(record: CheckRecord): Promise<boolean> {
    return buildsOnHolds(this.#stateDir, record.workspace, record.builds_on);
  }

  // May return a record of another version of the Task.
  async last(workspace: string, ticket: string): Promise<CheckRecord | undefined> {
    return (await this.records(workspace, ticket)).reduce<CheckRecord | undefined>((last, record) => (last === undefined || record.ended_at > last.ended_at ? record : last), undefined);
  }

  // Missing records and invalid JSON are skipped. Other file read errors propagate.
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

export { commitCheck, drainCheckAttempts } from './task-check-attempt.js';

export const recordMode = (mode: unknown): CheckMode => (mode === 'follow_up' ? 'follow_up' : 'full');

export function refuseDraft(ticket: string, task: string): void {
  if (isDraft(task)) {
    throw new FactoryError('task_draft', `${TASK_DIR}/${ticket}.md is a draft: the Context owner has not written the Task yet.`);
  }
}

export interface CheckOptions {
  claudePath: string | undefined;
  sandbox: SandboxSettings | undefined;
  // Omitted model uses Claude's default.
  model: string | undefined;
  effort?: ReviewEffort | undefined;
  skills?: SkillList;
  steps?: PlanStep[];
  maxTurns: number;
  rulesMaxBytes: number;
  // Keep these directories out of the checker's read scope.
  stateDir: string;
  configDir: string;
  worktreeRoot: string;
  codex?: CodexCheckSettings;
  // The factory's Codex settings, also when automatic Codex checks are off. A Codex plan step reads by them.
  codexDefaults?: CodexCheckSettings;
  // Omitted executor uses Claude and may add Codex if due.
  executor?: TaskCheckExecutor;
  // TaskChecks permits follow-ups only for automatic checks.
  followUp?: boolean;
  // workflowFileLines from before the settings were resolved, so that a file that changes later leaves
  // a stale record. A check of a Task on its workspace's own workflow does not count without them.
  workflowFiles?: readonly string[];
  signal?: AbortSignal;
  // Receives SDK messages in order. A rejected callback leaves the outcome intact.
  onMessage?: (message: SDKMessage) => Promise<void>;
}

export { braceAlternatives, checkDeniedRules, cutOutsideLinks, guardHooks, guardReason, OUTSIDE_LINK_NOTE } from './task-check-guard.js';

// Resolve the base or continues branch as Start would. A prepared builds_on
// commit takes precedence and must already exist locally.
async function checkCheckout(checkout: string, task: string, prepared?: PreparedPoint): Promise<CheckCheckout> {
  const base = taskStartBranch(parseFrontMatter(task));
  if (base === '' || base.startsWith('-') || (await runGit(checkout, ['check-ref-format', '--branch', base])).code !== 0) {
    throw new FactoryError('base_not_found', `The base "${base}" is not a valid branch name.`);
  }
  const { commit } = prepared === undefined ? await resolveTarget(checkout, base) : await buildsOnTarget(checkout, prepared);
  return detachedCheckout(checkout, commit);
}

export type CheckCheckout = { root: string; commit: string; remove: () => Promise<void> };

// Use the exact commit from the record without fetching.
export async function checkoutAtCommit(checkout: string, commit: string | null): Promise<CheckCheckout> {
  if (commit === null || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit) || (await runGit(checkout, ['cat-file', '-e', `${commit}^{commit}`])).code !== 0) {
    throw new FactoryError('commit_not_found', `The commit the check read (${commit === null ? 'none' : commit.slice(0, 12)}) is not in the work checkout.`);
  }
  return detachedCheckout(checkout, commit);
}

// Use the private check directory so other sessions cannot read the checkout.
async function detachedCheckout(checkout: string, commit: string): Promise<CheckCheckout> {
  const dir = await realpath(await mkdtemp(join(await prepareTaskChecksDir(), 'check-')));
  const root = join(dir, 'repo');
  const remove = async (): Promise<void> => {
    const failure = await removeWorktree(checkout, root);
    if (failure !== undefined) {
      console.error(failure);
    }
    await rm(dir, { recursive: true, force: true });
    // Prune after deleting the directory to clear a failed removal's registration.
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

export interface FollowUpPlan {
  of: CheckRecord;
  findings: CheckFinding[];
  diff: string;
}

// If eligibility cannot be determined, fall back to a full check.
// Changes to the lines (the chain and the workflow's files), previously read images or in-scope
// paths rule out reuse. After two consecutive follow-ups, run a full check.
export async function followUpPlan(store: CheckStore, workspace: Workspace, ticket: string, task: string, lines: readonly string[], commit: string, primary: PrimaryExecutor): Promise<FollowUpPlan | undefined> {
  try {
    const records = await store.records(workspace.name, ticket);
    const of = records.at(-1);
    if (of === undefined || primaryOf(of) !== primary || of.status !== 'checked' || of.output === null || of.output.verdict !== 'not_ready') {
      return undefined;
    }
    // A follow-up needs a finding that held the primary check itself.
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
    if (taskCheckSha256(old, images, lines) !== of.sha256) {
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

// Read images here because the checker cannot read the work checkout's Task folder.
export async function taskImages(workspace: Workspace, ticket: string, task: string): Promise<ResolvedImage[]> {
  const references = attachmentReferences(ticket, task);
  return references.length === 0 ? [] : resolveImages(imagesDir(workspace, ticket), ticket, references);
}

// Give the checker the same bytes used for its digest.
export async function placeImages(root: string, ticket: string, images: readonly ResolvedImage[]): Promise<ImageRef[]> {
  const imageDir = join(dirname(root), 'images');
  await (images.length > 0 ? writeImages(imageDir, images) : undefined);
  return images.map(({ name, alt, type }) => ({ ticket, name, alt, type, path: join(imageDir, name) }));
}

// An error removing the checkout after a result is built is reported as
// cleanupFailure. If the check itself throws, preserve its error.
export async function runTaskCheck(workspace: Workspace, ticket: string, task: string, options: CheckOptions): Promise<CheckRun> {
  const run = await checkRecordOf(workspace, ticket, task, options);
  if (options.signal?.aborted !== true) {
    return { ...run, task };
  }
  const { points_proposal: _dropped, ...record } = run.record;
  return { ...run, record, cancelled: true, task };
}

const NO_CODEX: CodexCheckSettings = { gate: { on: false, reason: 'no Codex settings were given' }, model: undefined, timeoutMs: 1, maxTokens: 0 };

async function checkRecordOf(workspace: Workspace, ticket: string, task: string, options: CheckOptions): Promise<Omit<CheckRun, 'task'>> {
  const startedAt = new Date().toISOString();
  const primary: PrimaryExecutor = options.executor === 'codex' ? 'codex' : 'claude';
  const unrun = primary === 'codex'
    ? { executor: primary, model: options.codex?.model ?? null, effort: options.codex?.effort ?? null, cost_usd: 0 }
    : { executor: primary, model: options.model ?? null, effort: options.effort ?? null, cost_usd: null };
  const chain = await buildsOnChain(workspace, ticket, task);
  const lines = [...chainLines(chain), ...(options.workflowFiles ?? [])];
  const prepared = await preparedPoint(options.stateDir, workspace, task);
  const reading = prepared === undefined ? {} : { builds_on: [{ ticket: prepared.ticket, sha256: chain.tasks[0]?.sha256 ?? null, how: 'prepared', commit: prepared.commit } satisfies BuildsOnRecord] };
  const references = attachmentReferences(ticket, task);
  let images: ResolvedImage[];
  try {
    images = await taskImages(workspace, ticket, task);
  } catch (error) {
    const message = error instanceof FactoryError ? error.message : 'The Task file\'s images could not be read.';
    return { record: {
      workspace: workspace.name, ticket, sha256: taskCheckSha256(task, await imageHashes(imagesDir(workspace, ticket), references), lines), ...reading, commit: null, status: 'failed', output: null,
      error: message, ...unrun, started_at: startedAt, ended_at: new Date().toISOString(), mode: 'full',
    } };
  }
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
  let spawned = false;
  const onSpawn = (): void => {
    spawned = true;
  };
  let stepRuns: Promise<PlanStepRun[]> = Promise.resolve([]);
  const run = async (): Promise<Omit<CheckRun, 'task'>> => {
    const cwd = checkout.root;
    const plan = options.followUp === true ? await followUpPlan(new CheckStore(options.stateDir), workspace, ticket, task, lines, checkout.commit, primary) : undefined;
    const record = plan === undefined ? fullRecord : { ...fullRecord, mode: 'follow_up' as CheckMode, follow_up_of: plan.of.sha256 };
    const source = proposalSource(task, ticket);
    const refs = await placeImages(checkout.root, ticket, images);
    const redactor = new Redactor({ cwd });
    const failed = (error: string): Omit<CheckRun, 'task'> => ({ record: {
      ...record, commit: checkout.commit, status: 'failed', output: null, error, ...unrun, started_at: startedAt, ended_at: new Date().toISOString(),
    } });
    // When the checkout contains the prepared work, omit the dependency Task text from the prompt.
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
    let outcome: Awaited<ReturnType<typeof runStructuredSession<Estimated<CheckOutput> | Estimated<FollowUpOutput>>>>;
    const due = options.executor === 'both' ? { due: true as const, reason: BOTH_REASON }
      : options.executor !== undefined || options.codex === undefined ? { due: false as const } : await codexCheckDue(options.stateDir, workspace.name, ticket, task);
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
    const maxFiles = (await norms(workspace.name, options.configDir)).norms.slice.change_max_files;
    // Last before the sessions, so the faults of the check's own settings and skills come first.
    const flow = await stepsWithoutImplementer(workspace.name, task, options.configDir, redactor);
    if ('error' in flow) {
      return failed(flow.error);
    }
    const codexRun = { workspace, root: cwd, images: refs.map((ref) => ref.path), stateDir: options.stateDir, worktreeRoot: options.worktreeRoot, configDir: options.configDir, sandbox: options.sandbox !== undefined, signal, onSpawn };
    // Use the check's hook in place of the general path hooks. The sandbox exposes
    // this check's folder and the session's temporary folder.
    const session = {
      cwd, claudePath: options.claudePath, sandbox: options.sandbox, model: options.model, effort: options.effort, maxTurns: options.maxTurns,
      pathDenials: async (sessionTmp: string) => ({ ...(await pathDenials({ session: 'task_check', workspace: workspace.name, checkout: workspace.workCheckout, sessionTmp,
        checkFolder: dirname(cwd), stateDir: options.stateDir, worktreeRoot: options.worktreeRoot, configDir: options.configDir })), hooks: undefined }),
      signal, images: refs,
    };
    const guard = async () => ({ deny: checkDeniedRules(workspace.workCheckout, options.stateDir, options.configDir), hooks: guardHooks(cwd, await tmpRoots()) });
    const startSteps = (decisions: DecisionDocs | undefined): void => {
      stepRuns = readPlan(steps, { session, guard, ticket, stateDir: options.stateDir, codex: { settings: options.codexDefaults ?? NO_CODEX, run: codexRun }, followUp: plan,
        prompt: (reading, blocks, previous) => checkPrompt(ticket, task, rules, blocks, decisions, sent.chain, prepared, previous, reading, flow.steps) });
    };
    if (primary === 'codex') {
      const decisions = await workspaceDecisionDocs(workspace.name, cwd, options.configDir);
      const prompt = checkPrompt(ticket, task, rules, skills.text, decisions, sent.chain, prepared, plan, undefined, flow.steps);
      startSteps(decisions);
      const part = await runCodexCheck(source === 'claude' ? `${prompt}${POINTS_INSTRUCTION}` : prompt, options.codex ?? NO_CODEX, {
        ...codexRun, reason: 'the workspace\'s plan check runs Codex', ...checkSchemas(plan !== undefined, source === 'claude'), role: 'primary',
      });
      const base = {
        ...record, ...(sent.record.length > 0 ? { builds_on: sent.record } : {}), ...skills.names, commit: checkout.commit, executor: primary, model: part.model, effort: part.reasoning_effort ?? null,
        cost_usd: 0, codex_tokens: part.tokens, started_at: startedAt, ended_at: part.ended_at,
      };
      if (part.status !== 'checked' || part.output === null) {
        return { record: { ...base, status: 'failed', output: null, error: part.error ?? 'The Codex check failed.' } };
      }
      const previous = 'previous' in part.output ? { previous: part.output.previous } : {};
      const proposal = proposalOf(source, part.output.points_estimate, task, { sha256: record.sha256, ended_at: part.ended_at }, redactor);
      return { record: { ...base, ...previous, status: 'checked', output: settleCheck(task, part.output, maxFiles, plan?.findings), error: null, ...(proposal === undefined ? {} : { points_proposal: proposal }) } };
    }
    // Wait for supplemental Codex before removing the checkout it reads.
    let codex: Promise<CodexCheck> | undefined;
    try {
      const decisions = await workspaceDecisionDocs(workspace.name, cwd, options.configDir);
      const promptWith = (blocks: string, previous?: Pick<FollowUpPlan, 'findings' | 'diff'>): string => checkPrompt(ticket, task, rules, blocks, decisions, sent.chain, prepared, previous, undefined, flow.steps);
      const chosen = promptWith(skills.text, plan);
      const prompt = source === 'claude' ? `${chosen}${POINTS_INSTRUCTION}` : chosen;
      startSteps(decisions);
      if (due.due) {
        codex = runCodexCheck(promptWith(codexSkills!.text), options.codex ?? NO_CODEX, { ...codexRun, reason: due.reason, schema: CHECK_SCHEMA, output: checkOutput });
      }
      outcome = await runStructuredSession(prompt, {
        ...session,
        // Inspect every message so a later failure cannot reveal details of a withheld read.
        onMessage: async (message) => {
          redactor.reviewMessage(message);
          await options.onMessage?.(message);
        },
      }, {
        ...checkSchemas(plan !== undefined, source === 'claude'), noun: 'check', outputNoun: 'output', ...(await guard()),
      });
    } catch (error) {
      await codex;
      return failed(redactor.failure(`The check could not build its path denials: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1000)));
    }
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
  // Wait for plan steps even on failure so their checkout stays available.
  const inCheckout = async (): Promise<Omit<CheckRun, 'task'>> => {
    const built = await run().finally(() => stepRuns);
    return joinPlanSteps(spawned ? { ...built, launched: true } : built, await stepRuns);
  };
  return removedAfter(inCheckout, () => checkout.remove());
}

// Fall back to the archive only when the live Task file is missing.
async function currentTask(workspace: Workspace, ticket: string, reads?: LookReads): Promise<{ text: string; sha256: string } | undefined> {
  for (const archived of [false, true]) {
    try {
      const text = await lookTask(reads, workspace, ticket, archived);
      return { text, sha256: await sharedCheckSha256(reads, workspace, ticket, text, archived) };
    } catch (error) {
      if (!(error instanceof FactoryError) || error.code !== 'task_not_found') {
        throw error;
      }
    }
  }
  return undefined;
}

export interface CheckView {
  check: CheckRecord | null;
  stale: boolean;
  running: boolean;
  current_sha256: string | null;
  // A reason appears only if the current Task needs no check and has no valid record.
  check_reason: string | null;
  points_proposal?: PointsProposal;
  // Omitted while checking, on drafts or without lines to show.
  step_lines?: PlanStepLine[];
  // Step records for the current Task when the displayed check is stale.
  own_steps?: PlanStepRecord[];
}

export {
  type CheckGate, checkerWords, type CheckSettings, checkSettings, CHECKS_OFF_REASON, codexSettings, gateReader, manualCheckSettings, POLICY_INVALID, policyOf, policyProblem, resolveTaskCheckPolicy, taskCheckGate,
  type TaskCheckPolicy, withPolicy,
} from './task-check-settings.js';

export const CHECKS_OFF = 'task_check_off';

export interface TaskChecksOptions extends CheckSettings {
  resolve: (name: string) => Promise<Workspace>;
  // Read for every launch. A failed read refuses the check.
  policy?: (workspace: string) => Promise<TaskCheckPolicy>;
  // Called after the check runs, including cancellation or failure to store its record.
  onSettled?: (workspace: string, ticket: string, settled: Settled) => void;
}

export interface Settled {
  record: CheckRecord | undefined;
  auto: boolean;
}

export interface CheckObserver {
  // Runs before setup, so observers can drop a pending automatic check.
  manualStart?: (workspace: string, ticket: string) => void;
  // Runs after releasing the ticket, including on setup failure.
  ended?: (workspace: string, ticket: string) => void;
}

// Allow one check per ticket on sf serve, including setup.
export class TaskChecks {
  readonly store: CheckStore;
  readonly #options: TaskChecksOptions;
  readonly #running = new Set<string>();
  readonly #observers: CheckObserver[] = [];

  constructor(options: TaskChecksOptions) {
    this.#options = options;
    this.store = new CheckStore(options.stateDir);
  }

  observe(observer: CheckObserver): void {
    this.#observers.push(observer);
  }

  isRunning(workspace: string, ticket: string): boolean {
    return this.#running.has(`${workspace}/${ticket}`);
  }

  runningIn(workspace: string): boolean {
    return [...this.#running].some((key) => key.startsWith(`${workspace}/`));
  }

  running(): Array<{ workspace: string; ticket: string }> {
    return [...this.#running].map((key) => {
      const slash = key.indexOf('/');
      return { workspace: key.slice(0, slash), ticket: key.slice(slash + 1) };
    });
  }

  runningCount(): number {
    return this.#running.size;
  }

  // Returns after setup without waiting for the check record to be stored.
  start(name: string, ticket: string): Promise<{ started: true; sha256: string }> {
    return this.#launch(name, ticket, undefined).then(({ started, sha256 }) => ({ started, sha256 }));
  }

  // ended returns the stored record, if any. Cancel before the commit to skip storage.
  // A different text digest from expect refuses the check. Await onRun with the
  // text digest before launch so its failure can also refuse the check.
  startAuto(name: string, ticket: string, signal: AbortSignal, options: { full?: boolean; expect?: string; onRun?: (sha256: string) => Promise<void> } = {}): Promise<{ started: true; sha256: string; ended: Promise<CheckRecord | undefined> }> {
    return this.#launch(name, ticket, signal, options);
  }

  async #launch(name: string, ticket: string, signal: AbortSignal | undefined, { full = false, expect, onRun }: Parameters<TaskChecks['startAuto']>[3] = {}): Promise<{ started: true; sha256: string; ended: Promise<CheckRecord | undefined> }> {
    const key = `${name}/${ticket}`;
    if (this.#running.has(key)) {
      throw new FactoryError('check_running', `A Task check of ${key} is already running.`);
    }
    // Reserve before the first await so concurrent starts cannot both pass.
    this.#running.add(key);
    // Track setup through record storage so serve shutdown can wait for the attempt.
    const tracked = checkAttempt({ workspace: name, ticket });
    if (signal === undefined) {
      for (const observer of this.#observers) {
        observer.manualStart?.(name, ticket);
      }
    }
    let workspace: Workspace, task: string, workflowFiles: string[], settings: CheckSettings;
    try {
      workspace = await this.#options.resolve(name);
      task = await readTask(workspace, ticket);
      if (expect !== undefined && taskSha256(task) !== expect) throw new FactoryError('task_changed', `The Task file of ${key} is not the text this check was saved for.`);
      refuseDraft(ticket, task);
      workflowFiles = await workflowFileLines(workspace, task);
      settings = await this.#settings(name, signal !== undefined);
      await onRun?.(taskSha256(task));
    } catch (error) {
      void tracked();
      this.#end(key, name, ticket, undefined);
      throw error;
    }
    const ended = tracked(runTaskCheck(workspace, ticket, task, { ...settings, workflowFiles, followUp: settings.followUp === true && signal !== undefined && !full, ...(signal !== undefined ? { signal } : {}) })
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

  #end(key: string, name: string, ticket: string, settled: Settled | undefined): void {
    this.#running.delete(key);
    if (settled !== undefined) {
      this.#options.onSettled?.(name, ticket, settled);
    }
    for (const observer of this.#observers) {
      observer.ended?.(name, ticket);
    }
  }

  // Reuse Task text, digest and record reads within the queue view. Steps need a policy read.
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
    const proposal = current === undefined ? undefined : this.#proposal(ticket, current.text, await stored(current.sha256));
    // Use the current Task's record for steps when the latest check is stale.
    const own = !steps || current === undefined ? undefined : stale ? await stored(current.sha256) : check ?? undefined;
    const lines = !steps || current === undefined || isDraft(current.text) ? [] : planStepLines(own, await this.#stepsOn(name));
    const running = this.isRunning(name, ticket);
    return {
      check, stale, running, current_sha256: current?.sha256 ?? null, check_reason: reason, ...(proposal === undefined ? {} : { points_proposal: proposal }),
      ...(running || lines.length === 0 ? {} : { step_lines: lines, ...(stale && own?.own_steps !== undefined ? { own_steps: own.own_steps } : {}) }),
    };
  }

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

  #proposal(ticket: string, task: string, record: CheckRecord | undefined): PointsProposal | undefined {
    return proposalFor(record, task, proposalSource(task, ticket));
  }

  async summary(name: string, ticket: string, reads?: LookReads): Promise<CheckSummary> {
    const view = await this.view(name, ticket, reads);
    if (view.check_reason !== null) {
      const summary = { state: 'not_needed', check_reason: view.check_reason, stale: false, running: view.running, blockers: 0, majors: 0, nits: 0, ended_at: null } as const;
      return { ...summary, start_note: startNote(summary) };
    }
    // The dependency commit can invalidate a record even when the digests match.
    return checkSummary(view.check ?? undefined, view.stale ? undefined : view.current_sha256 ?? undefined, view.running);
  }

  async current(name: string, ticket: string): Promise<{ sha256: string; record: CheckRecord | undefined; points_proposal?: PointsProposal }> {
    const workspace = await this.#options.resolve(name);
    const task = await readTask(workspace, ticket);
    const sha256 = await currentCheckSha256(workspace, ticket, task);
    const record = await this.store.read(name, ticket, sha256);
    const proposal = this.#proposal(ticket, task, record);
    return { sha256, record, ...(proposal === undefined ? {} : { points_proposal: proposal }) };
  }
}

const indent = (text: string, prefix: string): string[] => text.trimEnd().split(/\r?\n/).map((line) => `${prefix}${line}`);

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
