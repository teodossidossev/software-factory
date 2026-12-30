// Build read-only dashboard payloads. Share reads within a build to keep its rows consistent.
import { open, readFile, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { conversationUrl, MAX_CONVERSATION_URL, resultConversation, ticketConversation } from './conversation.js';
import type { DashboardActions, DashboardChecks, DashboardPlanner, DashboardQueue, DashboardSetup } from './dashboard.js';
import { deliveryView } from './dashboard-delivery.js';
import { type Landings, landingsOf } from './dashboard-landings.js';
import { CONFIRM_ACTIONS } from './dashboard-routes.js';
import { FactoryError } from './errors.js';
import { currentExplanation, ledgerStopEntries } from './explain.js';
import { roundCauses } from './round-causes.js';
import { costSum, keptJobCosts } from './job-cost.js';
import { tailLines } from './job-events.js';
import { claudeReviews, type Job, type JobStore } from './jobs.js';
import { mergedOnTarget } from './digest-jobs.js';
import { lastReviewCount, pendingReviewComments, shownLastReview } from './last-review-choices.js';
import { jobLead } from './lead-time.js';
import { nowText, toolWords } from './now-words.js';
import { isJudgementStop, judgementWords } from './own-step-result.js';
import { waits } from './planner.js';
import { historyOf, type HistoryReads, phaseOf, type Progress, progressOf, readSteps } from './progress.js';
import { LIMIT_RESET_HOLD_REASON } from './queue.js';
import { readReadyToTest } from './ready-to-test.js';
import { configDir } from './registry.js';
import { jobReviewResults } from './review-result-store.js';
import { isChangeCount } from './review-results.js';
import type { TicketRow, WorkspaceRow } from './setup.js';
import { QueueReads } from './queue-reads.js';
import { buildStore, SetupReads, shared } from './setup-reads.js';
import type { CheckSummary } from './task-check.js';
import { technicalRetryNote } from './technical-retry.js';
import { turnLimitLine } from './turn-limit.js';
import { mayTouch, parseFrontMatter, taskPoints, taskScope, taskSha256, taskSize, taskSlice } from './task-file.js';
import { type JobActions, type JobFacts, jobActions, NO_FACTS, settleEntries, type StopCode, stopFields } from './stops.js';
import { hasStagedFix } from './fix-history.js';
import { stopFindings } from './stop-findings.js';
import { visualJudgement } from './execution/screenshot-judgement.js';
import { visualConfirmation } from './execution/visual-confirm.js';
import { type LandingRecord, type LandingStatus, listLandings, OWNING_STATUSES, ticketLandingOwner } from './execution/auto-land.js';
import { atEarlyOwnStep, rowCommand } from './execution/workflow-step-control.js';
import { type OwnStepSummary, ownStepSummary, readOwnQuestion, readOwnSteps } from './own-steps-view.js';
import { stepFiles } from './dashboard-step-files.js';
import { stepsFacts } from './dashboard-strip.js';
import { usualsOf } from './dashboard-usual.js';
import { type Preparation, preparationFields, preparationOf, readPreparation } from './dashboard-preparation.js';
import { visionPages } from './vision.js';
import type { PreviewReason, PreviewView } from './managed-preview.js';
import { followLines, parseEvent } from './watch.js';
import { shownWatcher } from './watcher-records.js';
import { readWorkflowConfirmation } from './workflow-confirmation.js';

async function fileCounts(jobs: JobStore, job: Job): Promise<{ files: number; undeclared: number; deleted: number }> {
  const none = { files: 0, undeclared: 0, deleted: 0 };
  if (job.iteration === 0) {
    return none;
  }
  try {
    const files = (await jobs.readMeta(job.workspace, job.ticket, job.iteration)).files ?? [];
    return {
      files: files.length,
      undeclared: files.filter((change) => change.sensitive === 'undeclared').length,
      deleted: files.filter((change) => change.status === 'deleted').length,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return none;
    }
    throw error;
  }
}

type Verdict = 'clean' | 'fix' | 'failed' | null;
const verdictOf = (record: { verdict: 'clean' | 'fix' } | { error: string } | undefined): Verdict =>
  record === undefined ? null : 'verdict' in record ? record.verdict : 'failed';

// Read costs through the original job store. The build store can return a cached record older
// than the directory times used to validate the cost cache.
async function boardFacts(jobs: JobStore, store: JobStore, job: Job): Promise<{ cost_usd: number | null; cost_complete: boolean; review: Verdict; review_ended_at: string | null; gate: Verdict }> {
  const cost = costSum(await keptJobCosts(jobs, job.workspace, job.ticket, job));
  const review = job.iteration > 0 ? await store.readReview(job.workspace, job.ticket, job.iteration) : undefined;
  const gate = job.iteration > 0 ? await store.readGate(job.workspace, job.ticket, job.iteration) : undefined;
  return {
    cost_usd: cost.usd,
    cost_complete: cost.complete,
    review: verdictOf(review),
    review_ended_at: review !== undefined && 'verdict' in review ? review.ended_at : null,
    gate: verdictOf(gate),
  };
}

type MrHost = Awaited<ReturnType<DashboardActions['mergeRequestHost']>>;

async function mrHostOf(actions: DashboardActions, workspace: string): Promise<MrHost> {
  try {
    return await actions.mergeRequestHost(workspace);
  } catch (error) {
    console.error(error);
    return { host: null, reason: 'the Git host could not be determined' };
  }
}

async function handsOverOf(setup: DashboardSetup, workspace: string): Promise<boolean> {
  try {
    return (await setup.handoffOf(workspace)) === 'checkout';
  } catch (error) {
    console.error(error);
    return false;
  }
}

async function taskChangedOf(setup: DashboardSetup, job: Job): Promise<boolean | null> {
  if (job.state !== 'paused' || job.task_sha256 === undefined) {
    return null;
  }
  try {
    return taskSha256(await setup.taskText(job.workspace, job.ticket)) !== job.task_sha256;
  } catch { // An unreadable Task leaves its change status unknown.
    return null;
  }
}

// The page renders the action rules from stops.ts. An empty availability reason enables the action.
function jobSummary(job: Job, counts: { files: number; undeclared: number; deleted: number }, mrHost: MrHost, taskChanged: boolean | null, facts: JobFacts, progress: Progress | null, ownAttempt: string | undefined, ownStep: OwnStepSummary | undefined) {
  const now = new Date();
  const stop = stopFields(job, now);
  return {
    workspace: job.workspace, ticket: job.ticket, branch: job.branch, base: job.base, continues: job.continues ?? null, state: job.state,
    iteration: job.iteration, mr_attempts: job.mr_attempts, mr_conflict_turn: job.mr_conflict_turn, updated_at: job.updated_at, created_at: job.created_at,
    error: job.error ?? null, worktree: job.worktree, prepared_commit: job.prepared_commit,
    // The page's words for an early step fit only before the hand-over. The actions keep the fact at both stops after it.
    ...(job.completion_note !== undefined ? { completion_note: job.completion_note } : {}), ...(facts.earlyStep === true && job.iteration === 0 ? { early_step: true as const } : {}),
    fixes: job.fixes, gate_fixes: job.gate_fixes, gate_tokens: job.gate_tokens, ...counts,
    mr: job.mr, mr_host: mrHost, paused: job.paused ?? null, limit: job.limit ?? null, task_changed: taskChanged, turn_limit: ownAttempt ?? turnLimitLine(job) ?? null,
    handover: job.handover ?? null, handoff_skipped: job.handoff_skipped ?? null, claude_review: claudeReviews(job), progress,
    ...(ownStep === undefined ? {} : { own_step: ownStep }),
    ...stop, ...withPageLabels(withoutSimplify(jobActions(job, facts, now))), home_user_only: homeUserOnly(job, stop.stop_code, facts, now),
  };
}

// If Simplify was primary, promote the first remaining action only if it is not dangerous.
export function withoutSimplify({ actions, availability }: JobActions) {
  const dropped = actions.find((shown) => shown.action === 'simplify');
  const listed = actions.filter((shown) => shown !== dropped);
  const { simplify: _simplify, ...kept } = availability;
  return { actions: listed.map((shown, index) => (dropped?.primary === true && index === 0 && !shown.danger ? { ...shown, primary: true } : shown)), availability: kept };
}

// The page's names of the merge request actions, by action ID. stops.ts has other labels for them.
const PAGE_LABELS: Readonly<Record<string, string>> = { 'review-mr': 'Review the merge request', 'mr-create': 'Open merge request' };
export function withPageLabels<T extends { actions: JobActions['actions'] }>(shown: T): T {
  return { ...shown, actions: shown.actions.map((row) => ({ ...row, label: PAGE_LABELS[row.action] ?? row.label })) };
}

// These stops are the user's even while a coordinator owns the workspace's stops. ADR 0006, Standing
// delegation, reserves risk and proved quality-floor failures for the user. A question of the workflow
// is for a person, and only a person lets a step judge again.
const USER_ONLY_STOPS: readonly StopCode[] = ['decision_requested', 'workflow_question', 'workflow_edge_question', 'tests_failed', 'e2e_failed'];
function homeUserOnly(job: Job, code: StopCode | null, facts: JobFacts, now: Date): boolean {
  if (job.state !== 'needs_human') {
    return false;
  }
  return (code !== null && USER_ONLY_STOPS.includes(code)) || job.error?.code === 'workflow_floor_unmet' || isJudgementStop(job.error) || settleEntries(job, facts.ledger, now).length > 0;
}

// The first duration lookup can share the board build's store and current jobs.
async function progressFor(jobs: JobStore, job: Job, build?: HistoryReads): Promise<Progress | null> {
  if (phaseOf(job, false) === null) {
    return null;
  }
  const store = build?.store ?? jobs;
  const verdict = (record: object | undefined): boolean => record !== undefined && 'verdict' in record;
  const reviewing = job.state === 'awaiting_review';
  const done = {
    claude: reviewing && verdict(await store.readReview(job.workspace, job.ticket, job.iteration)),
    codex: reviewing && verdict(await store.readGate(job.workspace, job.ticket, job.iteration)),
  };
  return progressOf(job, { steps: await readSteps(job.worktree, job.ticket), done, durations: await historyOf(jobs).of(job.workspace, build), now: Date.now() });
}

// Disable Archive actions if a landing owns any revision of the ticket or ownership is unknown.
async function ruleFacts(jobs: JobStore, job: Job, mrHost: MrHost, handsOver: boolean, landings: Listed): Promise<JobFacts> {
  const owner = ticketLandingOwner(landings, job.workspace, job.ticket);
  const landing = owner === 'unresolved' ? 'unresolved' : owner === undefined ? null : 'owned';
  const earlyStep = await atEarlyOwnStep(jobs, job);
  if (job.state !== 'needs_human') {
    return { ...NO_FACTS, mrHost, handsOver, landing, earlyStep };
  }
  const last = job.iteration >= 1;
  return {
    ledger: await jobs.readLedger(job.workspace, job.ticket),
    review: last ? await jobs.readReview(job.workspace, job.ticket, job.iteration) : undefined,
    gate: last ? await jobs.readGate(job.workspace, job.ticket, job.iteration) : undefined,
    mrHost,
    handsOver,
    landing,
    earlyStep,
  };
}

type Listed = Awaited<ReturnType<typeof listLandings>>;

// The tail of the event log that the Now line reads. Only a judgement can be further back.
export const NOW_TAIL_BYTES = 256 * 1024;
const TOOL_CALL_CHUNK_BYTES = 1024 * 1024;
const TOOL_USE_BYTES = Buffer.from('"tool_use"');

interface NowLine {
  who: string;
  what: string;
  ts: string | null;
}

// Typed review and gate events also carry messages. Count only untyped SDK assistant records.
function implementerBlocks(raw: string): { ts: string | null; blocks: Array<Record<string, unknown>> } | undefined {
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(raw) as Record<string, unknown>;
  } catch { // Skip malformed log lines when looking for assistant messages.
    return undefined;
  }
  if (record === null || typeof record !== 'object' || record.type !== undefined) {
    return undefined;
  }
  const message = record.message as { type?: unknown; message?: { content?: unknown } } | undefined;
  const content = message?.type === 'assistant' ? message.message?.content : undefined;
  return Array.isArray(content) ? { ts: typeof record.ts === 'string' ? record.ts : null, blocks: content as Array<Record<string, unknown>> } : undefined;
}

function lastImplementerStep(lines: string[], worktree: string | null): NowLine | null {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const found = implementerBlocks(lines[index]!);
    for (const block of [...(found?.blocks ?? [])].reverse()) {
      if (block.type === 'tool_use') {
        return { who: 'Implementer', what: toolWords(String(block.name), block.input, worktree), ts: found!.ts };
      }
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        return { who: 'Implementer', what: nowText(block.text.trim().split('\n')[0]!), ts: found!.ts };
      }
    }
  }
  return null;
}

// The judgement of the newest own step that ended in this iteration. Null says that this end is no
// judgement, undefined that the line is no such end.
function stepJudgement(raw: string, iteration: number): NowLine | null | undefined {
  const record = raw.includes('"own_step"') ? parseEvent(raw) : undefined;
  if (record?.type !== 'own_step' || record.ignored === true || record.iteration !== iteration) {
    return undefined;
  }
  const { step, changes_requested: changes, ts } = record;
  return typeof step === 'string' && isChangeCount(changes) ? { who: step, what: judgementWords(changes), ts: typeof ts === 'string' ? ts : null } : null;
}

async function lastJudgement(jobs: JobStore, job: Job): Promise<NowLine | null> {
  const path = jobs.eventsPath(job.workspace, job.ticket);
  try {
    // The step that runs can log enough to push the last end out of the tail. Then read the whole log.
    const { size } = await stat(path);
    for (const raw of (await tailLines(path, NOW_TAIL_BYTES)).reverse()) {
      const found = stepJudgement(raw, job.iteration);
      if (found !== undefined) {
        return found;
      }
    }
    let latest: NowLine | null = null;
    if (size > NOW_TAIL_BYTES) {
      await followLines(path, false, (raw) => {
        const found = stepJudgement(raw, job.iteration);
        latest = found === undefined ? latest : found;
      });
    }
    return latest;
  } catch (error) {
    // The job was archived meanwhile, or has no events yet.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error instanceof FactoryError && error.code === 'job_not_found')) {
      return null;
    }
    throw error;
  }
}

// In joint review, show Claude until it has a verdict, then show Codex from the verdict time.
// This is a display rule for the Now line. Only a row with a step in place names a judgement. A command
// after Implement stands in the place of the reviewer while it runs.
async function nowOf(jobs: JobStore, job: Job, facts: { review: Verdict; review_ended_at: string | null }, preparation: Preparation | undefined, ownStep: OwnStepSummary | undefined): Promise<NowLine | null> {
  switch (job.state) {
    case 'starting':
    case 'working':
      return lastImplementerStep(await tailLines(jobs.eventsPath(job.workspace, job.ticket), NOW_TAIL_BYTES), job.worktree);
    case 'running_step':
      return ownStep === undefined ? null : lastJudgement(jobs, job);
    case 'awaiting_review': {
      const command = await rowCommand(jobs, job);
      if (command?.launched === true) {
        return { who: command.stepId, what: 'running its command', ts: command.since ?? job.updated_at };
      }
      if (!claudeReviews(job)) {
        return { who: 'Codex check', what: `reviewing round ${job.iteration}`, ts: job.updated_at };
      }
      return facts.review === 'clean' || facts.review === 'fix'
        ? { who: 'Codex check', what: `reviewing round ${job.iteration}`, ts: facts.review_ended_at }
        : { who: 'Claude\'s review', what: `reviewing round ${job.iteration}`, ts: job.updated_at };
    }
    case 'preparing_mr':
      return preparation?.now ?? null;
    default:
      return null;
  }
}

const toolUses = (raw: string): number =>
  raw.includes('"tool_use"') ? (implementerBlocks(raw)?.blocks.filter((block) => block.type === 'tool_use').length ?? 0) : 0;

// Keep a partial log line until a newline arrives. Serialize counts per log to share its offset.
// Restart the count when the inode changes or the file shrinks.
export class ToolCallCounter {
  private readonly seen = new Map<string, { ino: number; offset: number; count: number; rest: Buffer }>();
  private readonly running = new Map<string, Promise<number>>();
  bytesRead = 0;

  count(path: string): Promise<number> {
    const next = (this.running.get(path) ?? Promise.resolve(0)).catch(() => 0).then(() => this.read(path));
    this.running.set(path, next);
    return next;
  }

  private async read(path: string): Promise<number> {
    let handle;
    try {
      handle = await open(path, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.seen.delete(path);
        return 0;
      }
      throw error;
    }
    try {
      const { ino, size } = await handle.stat();
      let entry = this.seen.get(path);
      if (entry === undefined || entry.ino !== ino || size < entry.offset) {
        entry = { ino, offset: 0, count: 0, rest: Buffer.alloc(0) };
      }
      while (entry.offset < size) {
        const chunk = Buffer.alloc(Math.min(TOOL_CALL_CHUNK_BYTES, size - entry.offset));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, entry.offset);
        if (bytesRead === 0) {
          break;
        }
        entry.offset += bytesRead;
        this.bytesRead += bytesRead;
        const data = Buffer.concat([entry.rest, chunk.subarray(0, bytesRead)]);
        let start = 0;
        // Skip decoding lines without the ASCII marker to avoid converting the whole log to text.
        let use = data.indexOf(TOOL_USE_BYTES, start);
        for (let end = data.indexOf(10, start); end !== -1; end = data.indexOf(10, start)) {
          if (use !== -1 && use < end) {
            entry.count += toolUses(data.toString('utf8', start, end));
            use = data.indexOf(TOOL_USE_BYTES, end + 1);
          }
          start = end + 1;
        }
        entry.rest = Buffer.from(data.subarray(start));
      }
      this.seen.set(path, entry);
      return entry.count;
    } finally {
      await handle.close();
    }
  }
}

// Keep accepted findings visible if MR preparation fails and leaves the ledger stop in place.
// For gate caps, use the most recent iteration with a verdict.
async function stopOf(jobs: JobStore, job: Job): Promise<{ items: unknown[]; saves_lines: number | null } | null> {
  if (job.state !== 'needs_human') {
    return null;
  }
  const code = job.error?.code;
  if (code === 'simplify_offered') {
    const record = await jobs.readSimplify(job.workspace, job.ticket, job.iteration);
    const items = record !== undefined && 'suggestions' in record ? record.suggestions : [];
    return { items, saves_lines: items.reduce((sum, item) => sum + item.saves_lines, 0) };
  }
  const entries = ledgerStopEntries(code ?? '', await jobs.readLedger(job.workspace, job.ticket), job.iteration);
  if (entries !== null) {
    return { items: entries, saves_lines: null };
  }
  if (code === 'gate_rounds' || code === 'gate_budget') {
    for (let number = job.iteration; number >= 1; number -= 1) {
      const gate = await jobs.readGate(job.workspace, job.ticket, number);
      if (gate !== undefined && 'verdict' in gate) {
        return { items: gate.items, saves_lines: null };
      }
    }
  }
  return { items: [], saves_lines: null };
}

// A manual push can be recorded as merged in the log without a merge request.
export async function jobMerged(jobs: Pick<JobStore, 'eventsPath'>, job: Job): Promise<boolean> {
  return job.state === 'pushed' && (job.mr?.state === 'merged' || (await mergedOnTarget(jobs.eventsPath(job.workspace, job.ticket))));
}

export async function discussable(jobs: Pick<JobStore, 'eventsPath'>, job: Job): Promise<boolean> {
  return waits(job.state) || (job.state === 'pushed' && !(await jobMerged(jobs, job)));
}

// Match the run and prepared revision because a landing may own another revision of this ticket.
export function landingOf(records: ReadonlyArray<{ record: LandingRecord }>, job: Job): LandingStatus | null {
  const found = records.find(({ record: { key, status } }) => OWNING_STATUSES.includes(status) && key.workspace === job.workspace && key.ticket === job.ticket
    && key.created_at === job.created_at && key.iteration === job.iteration && key.sha === job.prepared_commit);
  return found === undefined ? null : found.record.status;
}

export async function plannerOf(jobs: JobStore, setup: DashboardSetup, job: Job, reads?: SetupReads) {
  const { owner, planning_chat } = await setup.planningOf(job.workspace, job.ticket, reads);
  let discuss: { message: string; url: string | null } | null = null;
  if (await discussable(jobs, job)) {
    const message = resultConversation(job.workspace, job.ticket, owner);
    const url = owner === 'chatgpt' ? conversationUrl(message) : null;
    discuss = { message, url: url !== null && url.length <= MAX_CONVERSATION_URL ? url : null };
  }
  return { owner, chat: planning_chat, discuss };
}

// Share the build's workspace and iteration reads with the first history lookup.
// Limit concurrent row reads while preserving the original job order.
export async function jobsPayload(jobs: JobStore, setup: DashboardSetup, actions: DashboardActions, toolCalls: ToolCallCounter, landings: Landings = landingsOf(jobs)) {
  const reads = new SetupReads();
  const store = buildStore(jobs, reads);
  const listed = await listLandings(dirname(jobs.root));
  const current = await reads.jobs(jobs);
  // Handle a rejection here in case a row fails before the build awaits landings.
  const recent = landings.recent(setup, current);
  recent.catch(() => undefined);
  const list = await inOrder(current, JOB_ROWS_AT_ONCE, async (job) => {
    const host = await shared(reads, `host:${job.workspace}`, () => mrHostOf(actions, job.workspace));
    const handsOver = await shared(reads, `hands-over:${job.workspace}`, () => handsOverOf(setup, job.workspace));
    const facts = await boardFacts(jobs, store, job);
    const preparation = job.state === 'preparing_mr' ? await readPreparation(jobs.eventsPath(job.workspace, job.ticket), job, Date.now()) : undefined;
    const own = await readOwnSteps(jobs, job);
    const ownStep = ownStepSummary(own?.view);
    const unusual = await usualsOf(jobs).onBoard(job, { usd: facts.cost_usd, complete: facts.cost_complete }, current, () => eventsText(jobs, job.workspace, job.ticket));
    return {
      ...jobSummary(job, await fileCounts(store, job), host, await taskChangedOf(setup, job), await ruleFacts(store, job, host, handsOver, listed), await progressFor(jobs, job, { store, current }), await technicalRetryNote(jobs, job), ownStep),
      // The Board shows only the result of a workflow that has completed.
      ...(own !== undefined && job.state === 'completed' ? { own_workflow: own.own_workflow } : {}),
      ...preparationFields(preparation, 'board'), title: await setup.taskTitle(job.workspace, job.ticket, reads), ...facts, ...(unusual === undefined ? {} : { unusual }),
      now: await nowOf(jobs, job, facts, preparation, ownStep), tool_calls: await toolCalls.count(jobs.eventsPath(job.workspace, job.ticket)), stop: await stopOf(store, job),
      planner: await plannerOf(jobs, setup, job, reads),
      last_review: lastReviewCount(await shownLastReview(jobs, job)),
      merged: await jobMerged(jobs, job), pending_review_comments: await pendingReviewComments(jobs, job), landing: landingOf(listed.records, job),
    };
  });
  return { jobs: list, landings: await recent };
}

const JOB_ROWS_AT_ONCE = 16;

// Reject on the first failure. The other lanes keep processing their rows.
async function inOrder<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}

export async function workspacesPayload(setup: DashboardSetup, stateDir: string) {
  const [rows, pages] = await Promise.all([setup.workspaces(), visionPages(stateDir)]);
  const workspaces: (WorkspaceRow & { vision?: true })[] = rows.map((row) => (pages.includes(row.name) ? { ...row, vision: true } : row));
  return { workspaces, ...(await setup.workspaceSettings()) };
}

async function checkOf(checks: DashboardChecks, workspace: string, ticket: string, reads?: QueueReads): Promise<CheckSummary | null> {
  try {
    return await checks.summary(workspace, ticket, reads);
  } catch (error) {
    console.error(error);
    return null;
  }
}

// Only waiting sessions about the plan get a mark. A read failure leaves the ticket visible.
async function plannerWaitingSince(planner: DashboardPlanner | undefined, row: TicketRow): Promise<string | null> {
  const session = await planner?.session(row.workspace, row.ticket).catch(() => undefined);
  return session === undefined || session.result_of !== undefined ? null : session.waiting_since ?? null;
}

// The Board's queue hold label excludes usage-limit resets and failed automatic updates.
function manualHold(view: { held: boolean; hold_reason: string | null }): boolean {
  return view.held && view.hold_reason !== LIMIT_RESET_HOLD_REASON && !(view.hold_reason ?? '').startsWith('auto_land:');
}

// Share one QueueReads across the queue, tickets, dependencies and checks so they agree.
// Queue positions are 1-based. The queue count includes every workspace.
export async function ticketsPayload(setup: DashboardSetup, checks: DashboardChecks | undefined, queue: DashboardQueue | undefined, planner?: DashboardPlanner) {
  const reads = new QueueReads();
  const [view, rows, archived, jobLandsAfter, chains] = await Promise.all([
    queue === undefined ? undefined : queue.view(reads), setup.tickets(reads), setup.archivedTickets(reads), setup.jobDependencies(reads), setup.chains(reads),
  ]);
  const same = (row: TicketRow) => (other: { workspace: string; ticket: string }): boolean => other.workspace === row.workspace && other.ticket === row.ticket;
  const tickets = await Promise.all(rows.map(async (row) => {
    const failed = view?.errors.find(same(row));
    const entry = view?.entries.find(same(row));
    return {
      ...(await ticketEntry(row, checks, reads)),
      queue_position: entry?.position ?? null,
      queue_error: failed === undefined ? null : { code: failed.code, message: failed.message },
      queue_reason: entry?.plan_reason ?? null,
      queue_force: entry?.force ?? false,
      queue_retry: entry?.retry ?? null,
      queue_queued_at: entry?.queued_at ?? null,
      planner_waiting_since: await plannerWaitingSince(planner, row),
    };
  }));
  return {
    tickets, archived, job_lands_after: jobLandsAfter, chains,
    queue: view === undefined ? null : {
      max_running: view.max_running, running: view.running, queued_total: view.entries.length, held: view.held, hold_reason: view.hold_reason, next: view.next, on_limit: view.on_limit, limit_hold: view.limit_hold,
      manual_hold: manualHold(view),
      ...(view.next_text !== undefined ? { next_text: view.next_text } : {}),
    },
  };
}

export async function ticketEntry(row: TicketRow, checks: DashboardChecks | undefined, reads?: QueueReads) {
  const message = ticketConversation(row.workspace, row.ticket, row.request ?? undefined, row.attachments.map((attachment) => attachment.name), row.owner);
  const url = row.owner === 'chatgpt' ? conversationUrl(message) : null;
  // If the message is too long for a ChatGPT link, the page offers it to copy.
  return {
    ...row, conversation: { message, url: url !== null && url.length <= MAX_CONVERSATION_URL ? url : null },
    ...(checks !== undefined ? { check: await checkOf(checks, row.workspace, row.ticket, reads) } : {}),
  };
}

export function planOf(text: string, row: TicketRow) {
  const fields = parseFrontMatter(text) ?? new Map<string, string>();
  const scope = taskScope(fields);
  const sensitive = mayTouch(fields);
  const files: Array<{ path: string; sensitive: boolean }> = [];
  for (const path of [...(scope ?? []), ...sensitive]) {
    if (!files.some((file) => file.path === path)) {
      files.push({ path, sensitive: sensitive.includes(path) });
    }
  }
  const waits = row.lands_after.map((dep) => ({ ticket: dep.workspace === row.workspace ? dep.ticket : `${dep.workspace}/${dep.ticket}`, state: dep.state, merged: dep.state === 'merged' }));
  return {
    starts_from: fields.get('base') ?? row.base, files, scoped: scope !== undefined, waits_for: waits,
    size: taskSize(fields), kind: taskSlice(fields).kind, points: pointsOf(fields),
  };
}

function pointsOf(fields: Map<string, string>): number | null {
  try {
    return taskPoints(fields) ?? null;
  } catch (error) {
    if (error instanceof FactoryError) {
      return null;
    }
    throw error;
  }
}

async function eventsText(jobs: JobStore, workspace: string, ticket: string): Promise<string> {
  try {
    return await readFile(jobs.eventsPath(workspace, ticket), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
    return '';
  }
}

function stateHistory(text: string) {
  type Entry = { ts: string; from: string | null; to: string; error?: { code: string; message: string } }
    | { ts: string; event: 'gate_overridden'; code: string; unapplied: number }
    | { ts: string; event: 'merge_request'; action: string; number: number; url: string; state: string }
    | { ts: string; event: 'quick_fix'; iteration: number };
  const history: Entry[] = [];
  for (const line of text.split('\n')) {
    let record: {
      ts?: unknown; iteration?: unknown; type?: unknown; code?: unknown; unapplied?: unknown; action?: unknown; number?: unknown; url?: unknown; mr_state?: unknown;
      state?: { from: string | null; to: string; error?: { code: string; message: string } };
    };
    try {
      record = JSON.parse(line) as typeof record;
    } catch { // Skip malformed log lines when building the history.
      continue;
    }
    if (typeof record === 'object' && record !== null && record.type === 'merge_request') {
      history.push({ ts: String(record.ts), event: 'merge_request', action: String(record.action), number: Number(record.number), url: String(record.url), state: String(record.mr_state) });
    } else if (typeof record === 'object' && record !== null && typeof record.state === 'object' && record.state !== null) {
      const { from, to, error } = record.state;
      history.push({ ts: String(record.ts), from: from ?? null, to, ...(error !== undefined ? { error } : {}) });
    } else if (typeof record === 'object' && record !== null && record.type === 'gate_overridden') {
      history.push({ ts: String(record.ts), event: 'gate_overridden', code: String(record.code), unapplied: typeof record.unapplied === 'number' ? record.unapplied : 0 });
    } else if (typeof record === 'object' && record !== null && record.type === 'quick_fix' && record.action === 'quick') {
      history.push({ ts: String(record.ts), event: 'quick_fix', iteration: Number(record.iteration) });
    }
  }
  return history;
}

export type PreviewDetail = { created_at: string; at: string; saved: string } & (
  | { status: 'starting' }
  | { status: 'unavailable'; reason: PreviewReason }
  | { status: 'ready'; port?: number; url?: string }
);

export function previewDetail(view: PreviewView | undefined, remote: boolean): PreviewDetail | undefined {
  if (view === undefined || view.status !== 'ready' || !remote) {
    return view === undefined ? undefined : { ...view };
  }
  const { port: _port, url: _url, ...shown } = view;
  return shown;
}

// Copy the shared detail when adding a preview so requests cannot change each other's view.
export function withPreview<T extends object>(detail: T, view: PreviewView | undefined, remote: boolean): T | (T & { preview: PreviewDetail }) {
  const preview = previewDetail(view, remote);
  return preview === undefined ? detail : { ...detail, preview };
}

export function jobDetail(...args: Parameters<typeof jobFields>): Promise<Awaited<ReturnType<typeof jobFields>> & { preview?: PreviewDetail }> {
  return jobFields(...args);
}

async function jobFields(jobs: JobStore, job: Job, gate: boolean, actions: DashboardActions, setup: DashboardSetup, normsDir: string = configDir()) {
  const iterations = [];
  for (let number = 1; number <= job.iteration; number += 1) {
    try {
      const meta = await jobs.readMeta(job.workspace, job.ticket, number);
      iterations.push({
        number, started_at: meta.started_at, ended_at: meta.ended_at, cost_usd: meta.cost_usd,
        changed_files: meta.changed_files.length, patch_truncated: meta.patch_truncated, denials: meta.denials.length,
        files: meta.files ?? null,
        review: (await jobs.readReview(job.workspace, job.ticket, number)) ?? null,
        gate: (await jobs.readGate(job.workspace, job.ticket, number)) ?? null,
        gate_override: (await jobs.readGateOverride(job.workspace, job.ticket, number)) ?? null,
        simplify: (await jobs.readSimplify(job.workspace, job.ticket, number)) ?? null,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
  const mrText = await jobs.readMrText(job.workspace, job.ticket);
  const mrHost = await mrHostOf(actions, job.workspace);
  const landings = await listLandings(dirname(jobs.root));
  const facts = await ruleFacts(jobs, job, mrHost, await handsOverOf(setup, job.workspace), landings);
  const ledger = job.state === 'needs_human' ? facts.ledger : await jobs.readLedger(job.workspace, job.ticket);
  const events = await eventsText(jobs, job.workspace, job.ticket);
  const history = stateHistory(events);
  const results = await jobReviewResults(jobs, job);
  const readyToTest = await readReadyToTest(jobs, job);
  const progress = await progressFor(jobs, job);
  const preparation = job.state === 'preparing_mr' ? preparationOf(job, events, Date.now()) : undefined;
  const own = await readOwnSteps(jobs, job, true);
  const question = await readOwnQuestion(jobs, job);
  const files = await stepFiles(jobs, job);
  // When the causes cannot be counted, the page has the rest of the detail.
  const causes = await roundCauses(jobs, job.workspace, job.ticket, job, events).catch((error: unknown) => {
    console.error(error);
    return undefined;
  });
  const unusual = await usualsOf(jobs).onPage(job, causes);
  const watched = await shownWatcher(jobs, job.workspace, job.ticket, job.created_at);
  return {
    job: {
      ...jobSummary(job, await fileCounts(jobs, job), mrHost, await taskChangedOf(setup, job), facts, progress, await technicalRetryNote(jobs, job), ownStepSummary(own?.view)),
      ...(own === undefined ? {} : { own_workflow: own.own_workflow }), ...preparationFields(preparation, 'detail'), planner: await plannerOf(jobs, setup, job),
      ...(unusual === undefined ? {} : { unusual }),
    },
    ...(own?.view === undefined ? {} : { own_steps: own.view }),
    // Only at a question that offers drafts, also while none can be shown.
    ...(question === undefined ? {} : { question }),
    iterations,
    mr: mrText !== undefined,
    // The title comes from the saved MR text, which can differ from the title on the host.
    mr_title: mrText === undefined ? null : (mrText.split(/\r?\n/)[0] ?? ''),
    gate,
    ledger,
    settle_ids: settleEntries(job, ledger, new Date()).map((entry) => entry.id),
    stop_findings: stopFindings(job, {
      ledger, review: facts.review, gate: facts.gate, accept: jobActions(job, facts, new Date()).availability.accept, saved_fix: job.state === 'needs_human' && (await hasStagedFix(jobs, job)),
    }, new Date()),
    // Use the routes' confirmation list so the remote page asks for the ticket on those actions.
    confirm_actions: [...CONFIRM_ACTIONS],
    history,
    lead: await jobLead(jobs, job.workspace, job.ticket, history, normsDir),
    // Show only an explanation bound to the current stop. Omit unfinished ones for old runs.
    explanation: await currentExplanation(jobs, job),
    last_review: await shownLastReview(jobs, job),
    // Reading results never throws. It includes Task checks from every version of the Task file.
    ...(results.length > 0 ? { review_results: results } : {}),
    // Review results keep every attempt, but show files on the last visit of a step alone.
    ...(files === undefined ? {} : { step_files: files }),
    // Only a job with a round or a stop because of a problem has them, when they could be counted.
    ...(causes === undefined ? {} : { round_causes: causes }),
    // Why this run was expensive or stopped. Only a run that was read has it.
    ...(watched === undefined ? {} : { watcher: watched }),
    // Bind confirmation to the result's SHA-256 so an older approval cannot cover new differences.
    visual_confirmation: await visualConfirmation(jobs, job),
    // Codex's verdicts are advisory and tied to the current capture.
    visual_judgement: await visualJudgement(jobs, job, events),
    // Omit when there is no hand-over, interruption or prepared job awaiting review.
    ...(readyToTest !== undefined ? { ready_to_test: readyToTest } : {}),
    steps_facts: await stepsFacts(jobs, job, { gate, results, events, landings, progress, configRoot: normsDir, cypress: preparation?.cypress?.detail }),
    delivery: await deliveryView(jobs, job, setup, { events, landings, mrText: mrText !== undefined }),
    // A missing or unreadable checkpoint leaves confirmation null.
    workflow_confirmation: await readWorkflowConfirmation(jobs, job),
  };
}
