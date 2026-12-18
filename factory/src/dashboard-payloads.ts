// The dashboard's payloads: what api/jobs, api/workspaces, api/tickets and a job's detail answer
// and what the change feed sends (the jobs with what each board card shows, the tickets with their
// conversation, check and place in the run queue, the planned ticket page's plan, a job's detail
// with its iterations and history). Read-only: every function reads the job store, the start
// screen's data, the Task checks and the run queue it is given, and changes nothing.
import { open, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { conversationUrl, MAX_CONVERSATION_URL, resultConversation, ticketConversation } from './conversation.js';
import type { DashboardActions, DashboardChecks, DashboardPlanner, DashboardQueue, DashboardSetup } from './dashboard.js';
import { deliveryView } from './dashboard-delivery.js';
import { type Landings, landingsOf } from './dashboard-landings.js';
import { CONFIRM_ACTIONS } from './dashboard-routes.js';
import { FactoryError } from './errors.js';
import { currentExplanation, ledgerStopEntries } from './explain.js';
import { claudeReviews, type Job, type JobStore } from './jobs.js';
import { mergedOnTarget } from './digest-jobs.js';
import { lastReviewCount, pendingReviewComments, shownLastReview } from './last-review-choices.js';
import { jobLead } from './lead-time.js';
import { waits } from './planner.js';
import { historyOf, type HistoryReads, phaseOf, type Progress, progressOf, readSteps } from './progress.js';
import { LIMIT_RESET_HOLD_REASON } from './queue.js';
import { readReadyToTest } from './ready-to-test.js';
import { configDir } from './registry.js';
import { jobReviewResults } from './review-result-store.js';
import type { TicketRow, WorkspaceRow } from './setup.js';
import { QueueReads } from './queue-reads.js';
import { buildStore, SetupReads, shared } from './setup-reads.js';
import type { CheckSummary } from './task-check.js';
import { turnLimitLine } from './turn-limit.js';
import { mayTouch, parseFrontMatter, taskPoints, taskScope, taskSha256, taskSize, taskSlice } from './task-file.js';
import { type JobActions, type JobFacts, jobActions, NO_FACTS, settleEntries, type StopCode, stopFields } from './stops.js';
import { hasStagedFix } from './fix-history.js';
import { stopFindings } from './stop-findings.js';
import { jobEngine, runEngine } from './execution/workflow-dispatch.js';
import { visualJudgement } from './execution/screenshot-judgement.js';
import { visualConfirmation } from './execution/visual-confirm.js';
import { type LandingRecord, type LandingStatus, listLandings, OWNING_STATUSES, ticketLandingOwner } from './execution/auto-land.js';
import { stepsFacts } from './dashboard-strip.js';
import { type Preparation, preparationFields, preparationOf, readPreparation } from './dashboard-preparation.js';
import { visionPages } from './vision.js';
import type { PreviewReason, PreviewView } from './managed-preview.js';
import { shortInput } from './watch.js';
import { readWorkflowConfirmation } from './workflow-confirmation.js';

// The file counts of the last published iteration: every file, the undeclared sensitive
// ones and the deleted ones; zeros before the first iteration or for an iteration without a list.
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

// What a board card shows besides the job record: the estimated cost of the iterations
// and their Claude reviews (the job card's sum), and the last iteration's Claude review and gate
// with the end of that review, which tell the pipeline segment of awaiting_review and since when
// the gate runs.
async function boardFacts(jobs: JobStore, job: Job): Promise<{ cost_usd: number | null; review: Verdict; review_ended_at: string | null; gate: Verdict }> {
  let cost: number | null = null;
  const add = (value: number | null | undefined): void => {
    if (typeof value === 'number') {
      cost = (cost ?? 0) + value;
    }
  };
  let review: Awaited<ReturnType<JobStore['readReview']>>;
  for (let number = 1; number <= job.iteration; number += 1) {
    try {
      add((await jobs.readMeta(job.workspace, job.ticket, number)).cost_usd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
    review = await jobs.readReview(job.workspace, job.ticket, number);
    add(review !== undefined && 'verdict' in review ? review.cost_usd : undefined);
  }
  const gate = job.iteration > 0 ? await jobs.readGate(job.workspace, job.ticket, job.iteration) : undefined;
  return {
    cost_usd: cost,
    review: verdictOf(review),
    review_ended_at: review !== undefined && 'verdict' in review ? review.ended_at : null,
    gate: verdictOf(gate),
  };
}

// Whether the merge request actions are on for a workspace: its Git host, or why not.
type MrHost = Awaited<ReturnType<DashboardActions['mergeRequestHost']>>;

async function mrHostOf(actions: DashboardActions, workspace: string): Promise<MrHost> {
  try {
    return await actions.mergeRequestHost(workspace);
  } catch (error) {
    console.error(error);
    return { host: null, reason: 'the Git host could not be determined' };
  }
}

// Whether a workspace hands its jobs ready for review over to its checkout (its handoff, else
// SF_HANDOFF, is checkout); a registry that cannot be read counts as off, logged.
async function handsOverOf(setup: DashboardSetup, workspace: string): Promise<boolean> {
  try {
    return (await setup.handoffOf(workspace)) === 'checkout';
  } catch (error) {
    console.error(error);
    return false;
  }
}

// Whether the Task file of a paused job changed since the Implementer was last given it:
// its sha256 against the job's; null for a job not paused, without a recorded sha256, or whose Task
// file cannot be read.
async function taskChangedOf(setup: DashboardSetup, job: Job): Promise<boolean | null> {
  if (job.state !== 'paused' || job.task_sha256 === undefined) {
    return null;
  }
  try {
    return taskSha256(await setup.taskText(job.workspace, job.ticket)) !== job.task_sha256;
  } catch { // the Task file cannot be read: unknown (null)
    return null;
  }
}

// continues: the branch of the open merge request the job continues (the one Approve pushes),
// null without one; mr: the merge request on the Git host, null before one is opened; mr_host:
// whether the merge request actions are on for the job's workspace; paused: what a pause interrupted,
// null unless paused (or parked on a usage limit); limit: the usage limit of a parked job
// (provider, resets_at, reset_seen), null otherwise; task_changed: taskChangedOf; turn_limit: the line of a chain that went on by
// itself after a turn limit, null without one; handover: the job in the user's checkout,
// null otherwise; handoff_skipped: why the automatic hand-over did not happen, null
// otherwise; mr_conflict_turn: the MR preparation ran a conflict turn, so no Retry;
// claude_review: whether the Claude review runs on the job (absent in job.json: true); progress: progressFor.
// From src/stops.ts: stop_code, stop_kind and stop_group, the canonical row of a needs_human
// job's stop (null in any other state); actions, the actions the job page shows in order;
// availability, every action's '' or why it is off, without Simplify (sf simplify only: Skip
// becomes the primary action at the simplification's offer). The page renders them and decides no rule.
// home_user_only: homeUserOnly.
function jobSummary(job: Job, counts: { files: number; undeclared: number; deleted: number }, mrHost: MrHost, taskChanged: boolean | null, facts: JobFacts, progress: Progress | null) {
  const now = new Date();
  const stop = stopFields(job, now);
  return {
    workspace: job.workspace, ticket: job.ticket, branch: job.branch, base: job.base, continues: job.continues ?? null, state: job.state,
    iteration: job.iteration, mr_attempts: job.mr_attempts, mr_conflict_turn: job.mr_conflict_turn, updated_at: job.updated_at, created_at: job.created_at,
    error: job.error ?? null, worktree: job.worktree, prepared_commit: job.prepared_commit,
    fixes: job.fixes, gate_fixes: job.gate_fixes, gate_tokens: job.gate_tokens, ...counts,
    mr: job.mr, mr_host: mrHost, paused: job.paused ?? null, limit: job.limit ?? null, task_changed: taskChanged, turn_limit: turnLimitLine(job) ?? null,
    handover: job.handover ?? null, handoff_skipped: job.handoff_skipped ?? null, claude_review: claudeReviews(job), progress,
    ...stop, ...withoutSimplify(jobActions(job, facts, now)), home_user_only: homeUserOnly(job, stop.stop_code, facts, now),
  };
}

// The job's actions without Simplify: dropped from the list (the next one primary when it was) and
// from the availability. Exported for the tests' served jobs (test/support/dashboard-client.ts).
export function withoutSimplify({ actions, availability }: JobActions) {
  const dropped = actions.find((shown) => shown.action === 'simplify');
  const listed = actions.filter((shown) => shown !== dropped);
  const { simplify: _simplify, ...kept } = availability;
  return { actions: listed.map((shown, index) => (dropped?.primary === true && index === 0 && !shown.danger ? { ...shown, primary: true } : shown)), availability: kept };
}

// The stops a coordinator never answers for the user (docs/adr/0006-workflow-engine.md: accepting
// risk and a proved quality-floor failure stay the user's): a waiting workflow decision, failed
// tests or e2e, the workflow's unmet quality floor, and a stop with ledger entries to settle. Home
// keeps such a needs_human job in Decide even while a connected coordinator owns the workspace's
// stops; any other stop, or another state, is false. A display rule: sf's commands check their own.
const USER_ONLY_STOPS: readonly StopCode[] = ['decision_requested', 'tests_failed', 'e2e_failed'];
function homeUserOnly(job: Job, code: StopCode | null, facts: JobFacts, now: Date): boolean {
  if (job.state !== 'needs_human') {
    return false;
  }
  return (code !== null && USER_ONLY_STOPS.includes(code)) || job.error?.code === 'workflow_floor_unmet' || settleEntries(job, facts.ledger, now).length > 0;
}

// A running job's progress (src/progress.ts): the steps file of its worktree, whether the iteration under
// review has the Claude review's and the gate's verdict, and the history's durations; null for a job not running.
// build: a jobs payload's store and current jobs, which the history's first read shares (History.of).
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

// What the rules of a job's actions read (src/stops.ts): for a needs_human job its ledger and the
// last iteration's Claude review and gate; for every job the workspace's Git host and whether it
// hands its jobs over (handsOver), and the engine of the job's run as its claim froze it (engine:
// a workflow job's unavailable check offers no Accept), and whether the automatic landing owns its
// ticket (landing: the fence of Archive and Merged — archive, from one listLandings read of the
// payload). Only the stopped jobs cost the extra reads.
async function ruleFacts(jobs: JobStore, job: Job, mrHost: MrHost, handsOver: boolean, landings: Listed): Promise<JobFacts> {
  const engine = runEngine(jobEngine, job);
  const owner = ticketLandingOwner(landings, job.workspace, job.ticket);
  const landing = owner === 'unresolved' ? 'unresolved' : owner === undefined ? null : 'owned';
  if (job.state !== 'needs_human') {
    return { ...NO_FACTS, mrHost, handsOver, engine, landing };
  }
  const last = job.iteration >= 1;
  return {
    ledger: await jobs.readLedger(job.workspace, job.ticket),
    review: last ? await jobs.readReview(job.workspace, job.ticket, job.iteration) : undefined,
    gate: last ? await jobs.readGate(job.workspace, job.ticket, job.iteration) : undefined,
    mrHost,
    handsOver,
    engine,
    landing,
  };
}

// The landing records of one listLandings read (src/execution/auto-land.ts).
type Listed = Awaited<ReturnType<typeof listLandings>>;

// The Now line reads at most this much of the end of events.jsonl; the tool calls are counted in
// chunks of TOOL_CALL_CHUNK_BYTES.
export const NOW_TAIL_BYTES = 256 * 1024;
const TOOL_CALL_CHUNK_BYTES = 1024 * 1024;
// What toolUses looks for, as bytes: plain ASCII, so a line holds it exactly when its text does.
const TOOL_USE_BYTES = Buffer.from('"tool_use"');
const NOW_TEXT_CHARS = 200;

interface NowLine {
  who: string;
  what: string;
  ts: string | null;
}

// The content blocks of an Implementer message: an SDK assistant message the session logged as it
// came (the reviewers' come as review_message and gate_event records); none for any other record.
function implementerBlocks(raw: string): { ts: string | null; blocks: Array<Record<string, unknown>> } | undefined {
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(raw) as Record<string, unknown>;
  } catch { // not JSON: not an Implementer message
    return undefined;
  }
  if (record === null || typeof record !== 'object' || record.type !== undefined) {
    return undefined;
  }
  const message = record.message as { type?: unknown; message?: { content?: unknown } } | undefined;
  const content = message?.type === 'assistant' ? message.message?.content : undefined;
  return Array.isArray(content) ? { ts: typeof record.ts === 'string' ? record.ts : null, blocks: content as Array<Record<string, unknown>> } : undefined;
}

// The complete lines of the last bytes of a file (the first, cut one dropped); none when it is missing.
async function tailLines(path: string, bytes: number): Promise<string[]> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    return start > 0 ? lines.slice(1) : lines;
  } finally {
    await handle.close();
  }
}

// The last thing the Implementer did, from the tail of the log: its last tool call (the verb and
// the short input of sf watch) or the first line of its last text.
function lastImplementerStep(lines: string[]): NowLine | null {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const found = implementerBlocks(lines[index]!);
    for (const block of [...(found?.blocks ?? [])].reverse()) {
      if (block.type === 'tool_use') {
        return { who: 'Implementer', what: `${String(block.name)} ${shortInput(block.input)}`, ts: found!.ts };
      }
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        const first = block.text.trim().split('\n')[0]!.replace(/\s+/g, ' ').trim();
        return { who: 'Implementer', what: first.length > NOW_TEXT_CHARS ? `${first.slice(0, NOW_TEXT_CHARS - 1)}…` : first, ts: found!.ts };
      }
    }
  }
  return null;
}

// Who acts now on a running job and what it does: the Implementer's last step, the
// reviewer of the last iteration (Codex once Claude's verdict of it is stored, as the gate of the
// joint round still runs, or from the start without the Claude review), in MR preparation the
// preparation's (src/dashboard-preparation.ts, read only for such a job); null for a job that is
// not running, or an Implementer with no step in the tail yet.
async function nowOf(jobs: JobStore, job: Job, facts: { review: Verdict; review_ended_at: string | null }, preparation: Preparation | undefined): Promise<NowLine | null> {
  switch (job.state) {
    case 'starting':
    case 'working':
      return lastImplementerStep(await tailLines(jobs.eventsPath(job.workspace, job.ticket), NOW_TAIL_BYTES));
    case 'awaiting_review':
      if (!claudeReviews(job)) {
        return { who: 'Codex gate', what: `reviewing iteration ${job.iteration}`, ts: job.updated_at };
      }
      return facts.review === 'clean' || facts.review === 'fix'
        ? { who: 'Codex gate', what: `reviewing iteration ${job.iteration}`, ts: facts.review_ended_at }
        : { who: 'Claude review', what: `reviewing iteration ${job.iteration}`, ts: job.updated_at };
    case 'preparing_mr':
      return preparation?.now ?? null;
    default:
      return null;
  }
}

const toolUses = (raw: string): number =>
  raw.includes('"tool_use"') ? (implementerBlocks(raw)?.blocks.filter((block) => block.type === 'tool_use').length ?? 0) : 0;

// The Implementer's tool calls of each job, counted incrementally: per events.jsonl the bytes
// already read, the count so far and the cut line at the end; a log replaced (a restart) or cut
// shorter is counted again from the start. One count per log at a time.
export class ToolCallCounter {
  private readonly seen = new Map<string, { ino: number; offset: number; count: number; rest: Buffer }>();
  private readonly running = new Map<string, Promise<number>>();
  // The bytes of every log read so far, across counts.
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
        // Only a line that holds TOOL_USE_BYTES is decoded: toolUses counts none in any other.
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

// What a stopped job waits on, for its card: the suggestions of the last simplification
// pass and the lines they save (simplify_offered), the ledger entries to settle (escalated,
// review_disputed: the ledger's unsettled ones), the open ones (review_churn), with those an Accept over the stop
// settled in the job's iteration (ledgerStopEntries), the items of the last gate (gate_rounds,
// gate_budget); none for any other stop; null unless the job is needs_human.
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

// Whether the job's run is merged: a pushed job whose merge request the Git host answered merged,
// or whose log records its pushed commit found on its target (merged_on_target, src/digest-jobs.ts).
export async function jobMerged(jobs: Pick<JobStore, 'eventsPath'>, job: Job): Promise<boolean> {
  return job.state === 'pushed' && (job.mr?.state === 'merged' || (await mergedOnTarget(jobs.eventsPath(job.workspace, job.ticket))));
}

// Whether the planner can discuss the job's result (plannerOf's discuss, POST .../planner/discuss):
// while the job waits for the User, and while a pushed job waits for its merge.
export async function discussable(jobs: Pick<JobStore, 'eventsPath'>, job: Job): Promise<boolean> {
  return waits(job.state) || (job.state === 'pushed' && !(await jobMerged(jobs, job)));
}

// The status of the automatic landing that owns the job's run at its revision (src/execution/auto-land.ts):
// the owning record whose key is the job's workspace, ticket, created_at, iteration and prepared
// commit; null without one. records: listLandings's, read once per payload.
export function landingOf(records: ReadonlyArray<{ record: LandingRecord }>, job: Job): LandingStatus | null {
  const found = records.find(({ record: { key, status } }) => OWNING_STATUSES.includes(status) && key.workspace === job.workspace && key.ticket === job.ticket
    && key.created_at === job.created_at && key.iteration === job.iteration && key.sha === job.prepared_commit);
  return found === undefined ? null : found.record.status;
}

// A job's planner block: who plans the ticket (owner), the ticket's planning chat link; while the
// planner can discuss the job's result (discussable), the message that opens the conversation about its result (a ChatGPT
// link when ChatGPT plans the ticket and it fits, else the message to copy). reads: the jobs
// payload's shared reads (Setup.planningOf).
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

// now: nowOf; tool_calls: the Implementer's tool calls in the job (ToolCallCounter); stop: stopOf;
// planner: plannerOf; last_review: the count of the last review's comments shown while the job waits
// at its iteration (src/last-review-choices.ts), null otherwise; merged: jobMerged;
// pending_review_comments: pendingReviewComments; landing: landingOf, the landing records read
// once for the whole list. landings: the Tasks landed within
// LANDINGS_RECENT_MS (src/dashboard-landings.ts), by the job store's Landings unless one is given,
// its listing given the current records this build listed. The rows are built JOB_ROWS_AT_ONCE at a
// time, in the list's order; each workspace's Git host and hand-over setting, the registry and each
// iteration's meta.json, review.json and gate.json are read once per build (buildStore), the duration
// history's first read sharing them and the current records.
export async function jobsPayload(jobs: JobStore, setup: DashboardSetup, actions: DashboardActions, toolCalls: ToolCallCounter, landings: Landings = landingsOf(jobs)) {
  const reads = new SetupReads();
  const store = buildStore(jobs, reads);
  const listed = await listLandings(dirname(jobs.root));
  const current = await reads.jobs(jobs);
  // The landings are read beside the rows (a failure of the rows first leaves it unawaited, not unhandled).
  const recent = landings.recent(setup, current);
  recent.catch(() => undefined);
  const list = await inOrder(current, JOB_ROWS_AT_ONCE, async (job) => {
    const host = await shared(reads, `host:${job.workspace}`, () => mrHostOf(actions, job.workspace));
    const handsOver = await shared(reads, `hands-over:${job.workspace}`, () => handsOverOf(setup, job.workspace));
    const facts = await boardFacts(store, job);
    const preparation = job.state === 'preparing_mr' ? await readPreparation(jobs.eventsPath(job.workspace, job.ticket), job, Date.now()) : undefined;
    return {
      ...jobSummary(job, await fileCounts(store, job), host, await taskChangedOf(setup, job), await ruleFacts(store, job, host, handsOver, listed), await progressFor(jobs, job, { store, current })),
      ...preparationFields(preparation, 'board'), title: await setup.taskTitle(job.workspace, job.ticket, reads), ...facts,
      now: await nowOf(jobs, job, facts, preparation), tool_calls: await toolCalls.count(jobs.eventsPath(job.workspace, job.ticket)), stop: await stopOf(store, job),
      planner: await plannerOf(jobs, setup, job, reads),
      last_review: lastReviewCount(await shownLastReview(jobs, job)),
      merged: await jobMerged(jobs, job), pending_review_comments: await pendingReviewComments(jobs, job), landing: landingOf(listed.records, job),
    };
  });
  return { jobs: list, landings: await recent };
}

// How many job rows a jobs payload builds at once: their reads overlap, the order stays the list's.
const JOB_ROWS_AT_ONCE = 16;

// work of each item, at most limit at once, the results in the items' order; rejects with the first
// failure (the work under way still ends).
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

// The workspaces, the hand-over default and the morning digest's settings. A workspace with a
// vision page in stateDir (src/vision.ts) has vision: true, the drawer's link to it; the others no key.
export async function workspacesPayload(setup: DashboardSetup, stateDir: string) {
  const [rows, pages] = await Promise.all([setup.workspaces(), visionPages(stateDir)]);
  const workspaces: (WorkspaceRow & { vision?: true })[] = rows.map((row) => (pages.includes(row.name) ? { ...row, vision: true } : row));
  return { workspaces, ...(await setup.workspaceSettings()) };
}

// A ticket's check summary for the board, or none when it cannot be read; reads: the build's.
async function checkOf(checks: DashboardChecks, workspace: string, ticket: string, reads?: QueueReads): Promise<CheckSummary | null> {
  try {
    return await checks.summary(workspace, ticket, reads);
  } catch (error) {
    console.error(error);
    return null;
  }
}

// The waiting mark of the ticket's planner session as it runs now (DashboardPlanner.session, which
// removes the record of one that ended): its waiting_since for a session on the plan, null for one
// on a job's result (result_of), for none, without the planner, and when the record cannot be read.
async function plannerWaitingSince(planner: DashboardPlanner | undefined, row: TicketRow): Promise<string | null> {
  // An unreadable record must not cost the board its tickets: no mark.
  const session = await planner?.session(row.workspace, row.ticket).catch(() => undefined);
  return session === undefined || session.result_of !== undefined ? null : session.waiting_since ?? null;
}

// Whether the user holds the run queue: held, with a reason that is not the usage limit reset's
// (queue.ts LIMIT_RESET_HOLD_REASON) nor an automatic landing's ("auto_land:", its own hold or a
// failure's: src/execution/auto-land-holds.ts). Home's lede says the queue is on hold only then.
function manualHold(view: { held: boolean; hold_reason: string | null }): boolean {
  return view.held && view.hold_reason !== LIMIT_RESET_HOLD_REASON && !(view.hold_reason ?? '').startsWith('auto_land:');
}

// The tickets without a live job, each with the ChatGPT conversation that plans it (the message
// and the prefilled URL), the tickets it lands after with their states, with the Task
// checks its last check, and its place in the run queue (queue_position, 1-based or
// null, and queue_error, the queue's failed start or null; queue_reason, why its plan holds
// it in the queue or null, queue_force, whether Start anyway was given, and queue_retry, the next try
// of a start that could not fetch or null; queue_queued_at, when it entered the queue, or null);
// job_lands_after: the same for the
// tickets with a live job, for the job page's Waits for and the board's Needed by; chains: each
// chain of parts with an active Task file (src/chains.ts), for the board's line; queue: the run
// queue's limit, running count, the count of its entries (queued_total, every workspace), hold (manual_hold: manualHold) and next ticket, with next_text when
// the resource gate has words for it (null without a queue). planner_waiting_since: since when the
// ticket's planner session waits for the user's answer (plannerWaitingSince), else null.
// One build's reads are shared (src/queue-reads.ts): the queue view, the lists and the check summaries
// read each workspace, folder, job record, Task text, check record and dependency state once, side by side.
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

// A row of the tickets payload: the ticket, its conversation and, with the Task checks, its check.
// The ChatGPT link only when ChatGPT plans it: Claude Code gets the message to copy. reads: the
// tickets payload's shared reads, none for a single row.
export async function ticketEntry(row: TicketRow, checks: DashboardChecks | undefined, reads?: QueueReads) {
  const message = ticketConversation(row.workspace, row.ticket, row.request ?? undefined, row.attachments.map((attachment) => attachment.name), row.owner);
  const url = row.owner === 'chatgpt' ? conversationUrl(message) : null;
  // A very long message does not fit a link; the page offers it to copy instead.
  return {
    ...row, conversation: { message, url: url !== null && url.length <= MAX_CONVERSATION_URL ? url : null },
    ...(checks !== undefined ? { check: await checkOf(checks, row.workspace, row.ticket, reads) } : {}),
  };
}

// The planned ticket page's plan in plain words, from the Task file's front matter as the
// jobs read it: the branch it starts from, the files it will change (scope, then may_touch, each
// path once, a may_touch one marked sensitive), whether there is a scope, and the tickets it waits
// for with the state of each, from the tickets row (a ticket of another workspace as
// <workspace>/<ticket>); its size and kind (taskSize, taskSlice's kind) and its points (null
// without the key or with a value taskPoints refuses).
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

// The Task's points for the page: null without the key or with a value taskPoints refuses (the
// page shows no points then).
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

// A job's events.jsonl, whole; '' before it exists.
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
    | { ts: string; event: 'merge_request'; action: string; number: number; url: string; state: string };
  const history: Entry[] = [];
  for (const line of text.split('\n')) {
    let record: {
      ts?: unknown; type?: unknown; code?: unknown; unapplied?: unknown; action?: unknown; number?: unknown; url?: unknown; mr_state?: unknown;
      state?: { from: string | null; to: string; error?: { code: string; message: string } };
    };
    try {
      record = JSON.parse(line) as typeof record;
    } catch { // not a JSON line: not part of the history
      continue;
    }
    if (typeof record === 'object' && record !== null && record.type === 'merge_request') {
      // The merge request opened, reused, merged or found changed on the host.
      history.push({ ts: String(record.ts), event: 'merge_request', action: String(record.action), number: Number(record.number), url: String(record.url), state: String(record.mr_state) });
    } else if (typeof record === 'object' && record !== null && typeof record.state === 'object' && record.state !== null) {
      const { from, to, error } = record.state;
      history.push({ ts: String(record.ts), from: from ?? null, to, ...(error !== undefined ? { error } : {}) });
    } else if (typeof record === 'object' && record !== null && record.type === 'gate_overridden') {
      // The user's override of the gate is part of the job's history.
      history.push({ ts: String(record.ts), event: 'gate_overridden', code: String(record.code), unapplied: typeof record.unapplied === 'number' ? record.unapplied : 0 });
    }
  }
  return history;
}

// A job's managed preview (src/managed-preview.ts) as the page on one port sees it: every view
// carries the hand-over's identity (created_at, at, saved); unavailable its reason; ready its port
// and url on the local port only, neither on the remote one.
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

// A job's detail with its preview for one page: a new object (the shared detail is never changed),
// or the detail itself when there is no preview.
export function withPreview<T extends object>(detail: T, view: PreviewView | undefined, remote: boolean): T | (T & { preview: PreviewDetail }) {
  const preview = previewDetail(view, remote);
  return preview === undefined ? detail : { ...detail, preview };
}

// A job's detail as every page gets it: jobFields, and the managed preview, which is never built
// here: withPreview adds it for each page's port.
export function jobDetail(...args: Parameters<typeof jobFields>): Promise<Awaited<ReturnType<typeof jobFields>> & { preview?: PreviewDetail }> {
  return jobFields(...args);
}

// normsDir: where norms.json is read for the lead-time target (src/lead-time.ts).
async function jobFields(jobs: JobStore, job: Job, gate: boolean, actions: DashboardActions, setup: DashboardSetup, normsDir: string = configDir()) {
  const iterations = [];
  for (let number = 1; number <= job.iteration; number += 1) {
    try {
      const meta = await jobs.readMeta(job.workspace, job.ticket, number);
      iterations.push({
        number, started_at: meta.started_at, ended_at: meta.ended_at, cost_usd: meta.cost_usd,
        changed_files: meta.changed_files.length, patch_truncated: meta.patch_truncated, denials: meta.denials.length,
        // The structured file list; null for an iteration whose meta.json has none.
        files: meta.files ?? null,
        // The Claude review: review.json as written; null while none ended.
        review: (await jobs.readReview(job.workspace, job.ticket, number)) ?? null,
        // The gate: gate.json as written; null while none ended.
        gate: (await jobs.readGate(job.workspace, job.ticket, number)) ?? null,
        // The user's override of the stopped gate: gate-override.json; null when none.
        gate_override: (await jobs.readGateOverride(job.workspace, job.ticket, number)) ?? null,
        // The simplification pass: simplify.json as written; null when none ran.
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
  return {
    job: { ...jobSummary(job, await fileCounts(jobs, job), mrHost, await taskChangedOf(setup, job), facts, progress), ...preparationFields(preparation, 'detail'), planner: await plannerOf(jobs, setup, job) },
    iterations,
    mr: mrText !== undefined,
    // The merge request's title on the Git host: the MR text's first line.
    mr_title: mrText === undefined ? null : (mrText.split(/\r?\n/)[0] ?? ''),
    // Whether the Codex gate is on (SF_GATE): the pipeline shows its step as off otherwise.
    gate,
    // The findings ledger: ledger.json as written; [] before the first Fix section.
    ledger,
    // The ids of the ledger entries the stop block offers Accept risk and Must fix for
    // (src/stops.ts settleEntries); [] unless the stop is one the user settles in.
    settle_ids: settleEntries(job, ledger, new Date()).map((entry) => entry.id),
    // The findings the stop card offers and its offer (src/stop-findings.ts); null unless the job
    // waits at a stop whose findings the user settles.
    stop_findings: stopFindings(job, {
      ledger, review: facts.review, gate: facts.gate, accept: jobActions(job, facts, new Date()).availability.accept, saved_fix: job.state === 'needs_human' && (await hasStagedFix(jobs, job)),
    }, new Date()),
    // The actions that need the job's ticket typed again on the remote port (POST_ROUTES'
    // confirm routes); the page asks for it exactly for these.
    confirm_actions: [...CONFIRM_ACTIONS],
    history,
    // The lead time from the job's start, where it went, and its target by the Task's size.
    lead: await jobLead(jobs, job.workspace, job.ticket, history, normsDir),
    // The plain explanation of the current stop: explanation.json while it is the job's
    // current stop's (pending, written or failed); null otherwise.
    explanation: await currentExplanation(jobs, job),
    // The last review's comments while the job waits at its iteration (src/last-review-choices.ts);
    // null otherwise.
    last_review: await shownLastReview(jobs, job),
    // The unified results of the review steps' attempts, the ticket's Task checks too
    // (src/review-result-store.ts), in the order they started; absent for a job without any.
    ...(results.length > 0 ? { review_results: results } : {}),
    // The current paired screenshots' differences to confirm, by their result's SHA-256, and the confirmation (src/execution/visual-confirm.ts); null otherwise.
    visual_confirmation: await visualConfirmation(jobs, job),
    // Codex's advisory verdicts on the current capture's differences, by case id (src/execution/screenshot-judgement.ts); null otherwise.
    visual_judgement: await visualJudgement(jobs, job, events),
    // The ready-to-test hand-over for the Merge request screen (src/ready-to-test.ts); absent in other states.
    ...(readyToTest !== undefined ? { ready_to_test: readyToTest } : {}),
    // What the job page's progress strip reads of the steps (src/dashboard-strip.ts stepsFacts).
    steps_facts: await stepsFacts(jobs, job, { gate, results, events, landings, progress, configRoot: normsDir, cypress: preparation?.cypress?.detail }),
    // How the job reaches its target: manual or the automatic landing, with its rail (src/dashboard-delivery.ts).
    delivery: await deliveryView(jobs, job, setup, { events, landings, mrText: mrText !== undefined }),
    // The run's decision batches and manual follow-ups (src/workflow-confirmation.ts); null without a checkpoint.
    workflow_confirmation: await readWorkflowConfirmation(jobs, job),
  };
}
