// The job page's progress strip: what a job's detail carries of its steps (steps_facts of
// src/dashboard-payloads.ts jobDetail) besides the job record: the gate level, per step handler
// whether it runs and which run now, the current iteration's tests and e2e with the credit each
// has, the MR text's prompt and the automatic landing of this revision. Read-only; what cannot be
// read is logged and leaves its fact empty, so the page keeps that step waiting.
import { claudeReviews, type Job, type JobStore } from './jobs.js';
import { jobEngine, runEngine } from './execution/workflow-dispatch.js';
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

// The handlers of the steps the strip shows, as the workflow's action bindings name them.
const STRIP_HANDLERS = ['claude_review', 'codex_gate', 'tests', 'e2e', 'mr_text'] as const;
type StripHandler = (typeof STRIP_HANDLERS)[number];
type CheckFact = 'running' | 'passed' | 'failed' | 'unavailable' | 'accepted_failing' | null;
const UNKNOWN_STEPS = (): Record<StripHandler, boolean | null> => ({ claude_review: null, codex_gate: null, tests: null, e2e: null, mr_text: null });
// Per handler whether its step runs (null: not known), and the handlers running now.
type StripSteps = { enabled: Record<StripHandler, boolean | null>; active: string[] };
// The landing records of one listLandings read (src/execution/auto-land.ts).
type Listed = Awaited<ReturnType<typeof listLandings>>;
const NO_SCRUB = { freeText: (text: string) => text };
const logFact = (job: Job, what: string, error: unknown): void => console.error(`${job.workspace}/${job.ticket}: the job page cannot read ${what}: ${error instanceof Error ? error.message : String(error)}`);
// A read of the strip: its value, or failed (logged) when it throws.
const factRead = <T>(job: Job, what: string, read: () => Promise<T>): Promise<T | 'failed'> => read().catch((error: unknown) => (logFact(job, what, error), 'failed' as const));

// What the progress strip reads besides the job (jobDetail's reads passed on): gate_level, the current
// iteration's; enabled and active, per handler whether its step runs and the handlers running now
// (workflowSteps, classicSteps); checks (checkFact); mr_prompt, an MR text prompt since the latest change
// to preparing_mr; landing, the automatic landing's ownership of this very revision (workspace, ticket,
// created_at, iteration, prepared commit; unresolved while a record cannot be read) and the latest
// held, refused or updated auto_land event of its id, a refusal without a record too; cypress_progress,
// while the e2e run of the MR preparation shows Cypress progress, that progress with the minutes so
// far and the run's limit (src/dashboard-preparation.ts), absent otherwise. What cannot be read is
// logged and leaves its fact empty.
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
  const steps: StripSteps = runEngine(jobEngine, job) === 'workflow' ? await workflowSteps(jobs, job, read.gate)
    : await classicSteps(job, read.gate, read.configRoot, read.progress, checks, seen.mrPrompt);
  // A gate level that cannot be read leaves whether the gate runs unknown.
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

// What the strip reads of the job's log: the run ids of the test and e2e runs started since the
// latest change to preparing_mr without their end, whether an MR text prompt came since then, and the
// latest held, refused or updated auto_land event of the landing (id; none without one).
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
    } catch { // a cut or foreign line says nothing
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

// The current iteration's run of the test command (kind tests) or the e2e command (e2e): running,
// else the latest of its classic record (tests-<N>.json, which an Accept rewrites) and its unified
// result. Credited, as docs/adr/0006's quality floor says: a pass run on this iteration; a pass reused
// from an earlier run only when that run is proved (provedResultReuse, provedRecordReuse); an Accept
// over a proved failure (accepted_from failed, with its accepted_at: the proof ready-to-test.ts asks).
// Anything else that is no failure (an unproved reuse, an Accept over a run that could not run or
// one whose record does not prove which) is unavailable. null when the iteration has neither.
async function checkFact(jobs: JobStore, job: Job, kind: 'tests' | 'e2e', results: readonly ReviewResult[], running: boolean): Promise<CheckFact> {
  if (running) {
    return 'running';
  }
  const read = job.iteration > 0 ? await factRead(job, `the ${kind} record`, () => jobs.readTests(job.workspace, job.ticket, job.iteration, kind)) : undefined;
  const record = read === 'failed' ? undefined : read;
  const result = results.filter((each) => each.step === kind && each.iteration === job.iteration).at(-1);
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

// A unified pass that reused an earlier run: proved when its proof names that run (its source, of the
// iteration reused_from names) and the job's results hold it as a pass of its own (no reuse) of the
// same command (its sha-256) on the same tree.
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

// A classic record of a pass that reused an earlier run (reused): proved when that run's record, of an
// iteration up to this one, is a pass of its own (no reuse) that started when reused says, of the same
// command on the same known tree (as ready-to-test.ts's legacyEvidence asks).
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

// The classic engine's steps: enabled by the job's Claude review, the gate setting, the tests always
// (docs/adr/0006's quality floor), the e2e by the registry's e2e command (null while it cannot be read),
// the MR text always. Active by the phase; in MR preparation the running checks and the prompted MR text.
async function classicSteps(job: Job, gate: boolean, configRoot: string, progress: Progress | null, checks: Record<'tests' | 'e2e', CheckFact>, mrPrompt: boolean): Promise<StripSteps> {
  const registry = await factRead(job, 'the workspace registry', () => loadRegistry(configRoot));
  const entry = registry === 'failed' ? undefined : registry.workspaces[job.workspace];
  const known = entry !== undefined ? true : null;
  const phase = progress?.phase ?? null;
  const active = phase === 'code' ? ['implement'] : phase === 'claude' ? ['claude_review'] : phase === 'codex' ? ['codex_gate']
    : phase === 'mr_text' ? [...(['tests', 'e2e'] as const).filter((kind) => checks[kind] === 'running'), ...(mrPrompt ? ['mr_text'] : [])] : [];
  return { enabled: { claude_review: claudeReviews(job), codex_gate: gate, tests: known, e2e: known && entry?.e2e_command !== undefined, mr_text: true }, active };
}

// The workflow engine's steps, from the job's frozen snapshot (a handler enabled when a step bound
// to it is enabled with all its ancestors; the Codex gate only while it is on in sf serve too (gate),
// since the frozen step holds the workflow's word alone) and its checkpoint (the handlers of the active cursor and
// parallel child attempts). A snapshot or checkpoint that cannot be read is logged: every step unknown
// (which one runs is not known either), none active.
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
  // The tests are required whatever the workflow says (docs/adr/0006's quality floor).
  const enabled = Object.fromEntries(STRIP_HANDLERS.map((handler) => [handler, handler === 'tests' || placed.some(({ node, ancestors }) => !isGroup(node) && handlerOf(node) === handler
    && ancestors.every((each) => isGroup(each) || each.enabled !== false))])) as Record<StripHandler, boolean>;
  const steps = new Map(placed.flatMap(({ node }) => (isGroup(node) ? [] : [[node.id, node] as const])));
  const live = checkpoint === undefined ? [] : [...activeAttempts(checkpoint)].map((attempt) => checkpoint.attempts[attempt]);
  const handlers = live.map((record) => (record?.disposition === 'active' ? steps.get(record.stepId) : undefined)).map((step) => (step === undefined ? undefined : handlerOf(step)));
  return { enabled: { ...enabled, codex_gate: enabled.codex_gate && gate }, active: [...new Set(handlers.filter((handler) => handler !== undefined))] };
}
