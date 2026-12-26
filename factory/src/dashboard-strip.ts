// Read facts for the job's progress strip. The workflow decides whether delivery can proceed.
import { claudeReviews, type Job, type JobStore, oldRun } from './jobs.js';
import { landingId, type listLandings, OWNING_STATUSES } from './execution/auto-land.js';
import type { Progress } from './progress.js';
import { loadRegistry } from './registry.js';
import { isIsoUtc, type ReviewResult } from './review-results.js';
import type { TestsRecord } from './test-command.js';
import { WorkflowCheckpointStore } from './workflow-checkpoint.js';
import { activeAttempts } from './workflow-checkpoint-schema.js';
import { place } from './workflow-graph.js';
import { isGroup, type Step } from './workflow-schema.js';
import { readWorkflowSnapshot } from './workflow-snapshot.js';

const STRIP_HANDLERS = ['claude_review', 'codex_gate', 'tests', 'e2e', 'mr_text'] as const;
type StripHandler = (typeof STRIP_HANDLERS)[number];
type CheckFact = 'running' | 'passed' | 'failed' | 'unavailable' | 'accepted_failing' | null;
const UNKNOWN_STEPS = (): Record<StripHandler, boolean | null> => ({ claude_review: null, codex_gate: null, tests: null, e2e: null, mr_text: null });
// An enabled value of null keeps the step waiting when the server cannot tell if it is enabled.
type StripSteps = { enabled: Record<StripHandler, boolean | null>; active: string[] };
type Listed = Awaited<ReturnType<typeof listLandings>>;
const NO_SCRUB = { freeText: (text: string) => text };
const logFact = (job: Job, what: string, error: unknown): void => console.error(`${job.workspace}/${job.ticket}: the job page cannot read ${what}: ${error instanceof Error ? error.message : String(error)}`);
const factRead = <T>(job: Job, what: string, read: () => Promise<T>): Promise<T | 'failed'> => read().catch((error: unknown) => (logFact(job, what, error), 'failed' as const));

// Landing ownership is for this prepared revision. Any unreadable record leaves it unresolved.
// A matching landing event can explain a refusal even without a record.
export async function stepsFacts(jobs: JobStore, job: Job, read: { gate: boolean; results: ReviewResult[]; events: string; landings: Listed; progress: Progress | null; configRoot: string; cypress?: string | undefined }) {
  const gateLevel = job.iteration > 0 ? await factRead(job, 'the gate level', () => jobs.readGateLevel(job.workspace, job.ticket, job.iteration)) : undefined;
  const id = typeof job.prepared_commit === 'string'
    ? landingId({ workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, iteration: job.iteration, sha: job.prepared_commit }) : null;
  const seen = eventFacts(read.events, id);
  const preparing = job.state === 'preparing_mr';
  const checks = {
    tests: await checkFact(jobs, job, 'tests', read.results, preparing && seen.open.tests.size > 0),
    e2e: await checkFact(jobs, job, 'e2e', read.results, preparing && seen.open.e2e.size > 0),
  };
  const steps: StripSteps = oldRun(job) ? await classicSteps(job, read.gate, read.configRoot, read.progress, checks, seen.mrPrompt)
    : await workflowSteps(jobs, job, read.gate);
  steps.enabled = gateLevel === 'failed' ? { ...steps.enabled, codex_gate: null } : steps.enabled;
  const owner: 'owned' | 'free' | 'unresolved' = read.landings.unreadable.length > 0 ? 'unresolved' : read.landings.records.some(({ id: owning, record }) => owning === id && OWNING_STATUSES.includes(record.status)) ? 'owned' : 'free';
  if (owner === 'unresolved') {
    logFact(job, 'whether the automatic landing owns it', `unreadable landing records: ${read.landings.unreadable.join(', ')}`);
  }
  return {
    gate_level: gateLevel === undefined || gateLevel === 'failed' ? null : gateLevel.level, ...steps, checks, mr_prompt: seen.mrPrompt, landing: { ownership: owner, outcome: seen.outcome },
    ...(preparing && read.cypress !== undefined ? { cypress_progress: read.cypress } : {}),
  };
}

// A new MR preparation clears earlier check starts and MR text prompts.
function eventFacts(text: string, id: string | null) {
  const open = { tests: new Set<string>(), e2e: new Set<string>() };
  let mrPrompt = false;
  let outcome: 'held' | 'refused' | 'updated' | null = null;
  for (const line of text.split('\n')) {
    if (!/"state":\{|"prompt":"|"type":"(?:tests|e2e|auto_land)/u.test(line)) {
      continue;
    }
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch { // Skip malformed log lines, including a partial write.
      continue;
    }
    const state = record.state as { to?: unknown } | undefined;
    const kind = record.type === 'tests_started' || record.type === 'tests' || record.type === 'tests_reused' ? 'tests' : record.type === 'e2e_started' || record.type === 'e2e' ? 'e2e' : null;
    if (state !== null && typeof state === 'object' && state.to === 'preparing_mr') {
      mrPrompt = false;
      open.tests.clear();
      open.e2e.clear();
    } else if (typeof record.prompt === 'string' && record.by !== 'user' && /(?:^|\n)MR preparation for \S+ on branch /u.test(record.prompt)) {
      mrPrompt = true;
    } else if (kind !== null && typeof record.run === 'string') {
      open[kind][record.type === `${kind}_started` ? 'add' : 'delete'](record.run);
    } else if (record.type === 'auto_land' && id !== null && record.landing_id === id && (record.action === 'held' || record.action === 'refused' || record.action === 'updated')) {
      outcome = record.action;
    }
  }
  return { open, mrPrompt, outcome };
}

// A running check wins. Only a later, different attempt can override the saved record.
// ADR 0006, Quality floor. Reuse needs proof. Accept needs a recorded failure and acceptance time.
// Null means neither source yielded a check.
async function checkFact(jobs: JobStore, job: Job, kind: 'tests' | 'e2e', results: readonly ReviewResult[], running: boolean): Promise<CheckFact> {
  if (running) {
    return 'running';
  }
  const read = job.iteration > 0 ? await factRead(job, `the ${kind} record`, () => jobs.readTests(job.workspace, job.ticket, job.iteration, kind)) : undefined;
  const record = read === 'failed' ? undefined : read;
  const result = results.filter((each) => each.step === kind && each.iteration === job.iteration).at(-1);
  // Accept updates the saved record. The result from that attempt would hide the acceptance.
  const newer = result !== undefined && (record === undefined || (record.workflow_result?.attempt !== result.attempt && (result.command_proof?.started_at ?? '') > record.started_at));
  if (newer) {
    if (result.status === 'pass') {
      return result.reused_from === null || provedResultReuse(result, results) ? 'passed' : 'unavailable';
    }
    return result.command_proof?.outcome === 'unavailable' || result.status === 'needs_human' ? 'unavailable' : 'failed';
  }
  if (record === undefined) {
    return null;
  }
  if (record.outcome === 'passed') {
    return record.reused === undefined || (await provedRecordReuse(jobs, job, kind, record)) ? 'passed' : 'unavailable';
  }
  if (record.outcome !== 'accepted_failing') {
    return record.outcome;
  }
  return record.accepted_from === 'failed' && isIsoUtc(record.accepted_at) && record.reused === undefined ? 'accepted_failing' : 'unavailable';
}

// Reuse must point directly to the original pass on the same command and tree.
function provedResultReuse(result: ReviewResult, results: readonly ReviewResult[]): boolean {
  const proof = result.command_proof;
  const source = proof?.source;
  if (proof === undefined || source === undefined || source.iteration !== result.reused_from || proof.tree === undefined) {
    return false;
  }
  const original = results.find((each) => each.step === result.step && each.iteration === source.iteration && each.attempt === source.attempt);
  return original !== undefined && original.status === 'pass' && original.reused_from === null
    && original.command_proof?.command_sha256 === proof.command_sha256 && original.command_proof.tree === proof.tree;
}

// The saved record identifies the original pass by iteration and exact start time.
async function provedRecordReuse(jobs: JobStore, job: Job, kind: 'tests' | 'e2e', record: TestsRecord): Promise<boolean> {
  const reused = record.reused;
  if (reused === undefined || !Number.isInteger(reused.iteration) || reused.iteration < 1 || reused.iteration > job.iteration || record.tree === undefined) {
    return false;
  }
  const read = await factRead(job, `the reused ${kind} record`, () => jobs.readTests(job.workspace, job.ticket, reused.iteration, kind));
  const original = read === 'failed' ? undefined : read;
  return original !== undefined && original.outcome === 'passed' && original.reused === undefined && original.tree === record.tree
    && original.command === record.command && original.started_at === reused.started_at;
}

// For an old run, read the saved phase. A missing workspace entry leaves tests and e2e unknown.
async function classicSteps(job: Job, gate: boolean, configRoot: string, progress: Progress | null, checks: Record<'tests' | 'e2e', CheckFact>, mrPrompt: boolean): Promise<StripSteps> {
  const registry = await factRead(job, 'the workspace registry', () => loadRegistry(configRoot));
  const entry = registry === 'failed' ? undefined : registry.workspaces[job.workspace];
  const known = entry !== undefined ? true : null;
  const phase = progress?.phase ?? null;
  const active = phase === 'code' ? ['implement'] : phase === 'claude' ? ['claude_review'] : phase === 'codex' ? ['codex_gate']
    : phase === 'mr_text' ? [...(['tests', 'e2e'] as const).filter((kind) => checks[kind] === 'running'), ...(mrPrompt ? ['mr_text'] : [])] : [];
  return { enabled: { claude_review: claudeReviews(job), codex_gate: gate, tests: known, e2e: known && entry?.e2e_command !== undefined, mr_text: true }, active };
}

// The frozen workflow and the live gate setting both govern whether the gate is shown as enabled.
// A missing checkpoint leaves no active attempts. A read error also leaves enabled steps unknown.
async function workflowSteps(jobs: JobStore, job: Job, gate: boolean): Promise<StripSteps> {
  const dir = jobs.dir(job.workspace, job.ticket);
  const snapshot = await factRead(job, 'the workflow snapshot', () => readWorkflowSnapshot(dir));
  const checkpoint = await factRead(job, 'the workflow checkpoint', () => new WorkflowCheckpointStore(dir, job, NO_SCRUB).load());
  if (snapshot === undefined || snapshot === 'failed' || checkpoint === 'failed') {
    return { enabled: UNKNOWN_STEPS(), active: [] };
  }
  const workflow = snapshot.workflow;
  const handlerOf = (step: Step): string | undefined => workflow.bindings.actions?.[step.action]?.handler;
  const placed = place(workflow.flow);
  // Show tests even without a bound step (ADR 0006, Quality floor).
  const enabled = Object.fromEntries(STRIP_HANDLERS.map((handler) => [handler, handler === 'tests' || placed.some(({ node, ancestors }) => !isGroup(node) && handlerOf(node) === handler
    && ancestors.every((each) => isGroup(each) || each.enabled !== false))])) as Record<StripHandler, boolean>;
  const steps = new Map(placed.flatMap(({ node }) => (isGroup(node) ? [] : [[node.id, node] as const])));
  const live = checkpoint === undefined ? [] : [...activeAttempts(checkpoint)].map((attempt) => checkpoint.attempts[attempt]);
  const handlers = live.map((record) => (record?.disposition === 'active' ? steps.get(record.stepId) : undefined)).map((step) => (step === undefined ? undefined : handlerOf(step)));
  return { enabled: { ...enabled, codex_gate: enabled.codex_gate && gate }, active: [...new Set(handlers.filter((handler) => handler !== undefined))] };
}
