// The workflow a job runs, frozen at its claim (ADR 0006): workflow.snapshot.json in the job's
// folder. The effective workflow (template, shared settings file, workspace overlay, the Task's
// overrides) is checked at each layer, the classic reviewers' availability written into it, the e2e
// steps pruned when the workspace has no e2e command, and the quality floor
// (src/workflow-quality.ts) validated at each layer. Later edits of the Task, the shared file, the
// overlay or the registry never touch the file; a Restart freezes the inputs of its time, and the
// old file goes to the archive with the old job.
//
// The classic reviewers, by step ID: claude_review is on when the review is on (Config.review), its
// step is enabled in the layer's merged workflow and claudeReviewDecision says so for the Task's
// review key (for the workflow engine also from what that workflow turns off, reviewsOff, and from its
// reviews.claude_review, which a classic claim's snapshot holds too without going by it); codex_gate
// when the review is on, its step enabled and the gate on (Config.gate). Both flags are written into a
// classic workflow as explicit enabled booleans, but for the gate of a workflow claim with the review
// on: its step holds the merged workflow's word alone, never Config.gate, which every round reads, so
// a gate that is on again after the claim joins the next one. The floor's facts follow the flags: review_enabled from Config.review, claude_review_eligible from Claude's
// flag, gate_eligible false with the gate's step off, true when the gate reviews alone and left
// open in a joint round (where the gate's level and the round decide, ReviewsPart.startReview and
// roundGateDecision); last_review_configured from the layer's skills list at last_review, else from
// the registry (floorFacts); e2e_configured from the registry.
//
// With SF_REVIEW=off a classic workflow has no review on any route. That gap is allowed, and
// recorded in floor_gaps, only when every other category holds with the review off and the same
// inputs with the review on (the gate, the Task's review key and every patch kept) close it at
// every layer; otherwise it is cited at the first layer the review on does not close.
//
// For the workflow engine, with the review on, two merged workflows are refused before the floor
// (checkReviewers): one that turns off the review the Task asks for by name, and one whose review round
// has no reviewer, which a last review does not replace. Then, whatever the review, a workflow whose steps
// stand in an order that the engine does not go through (checkOrder, by src/workflow-order.ts), so that no
// job stops there with its work done.
//
// The file: {"digest", "payload"} as UTF-8 JSON, two-space indents and one final LF. The payload's
// keys are schema_version, template_id, workflow, required_check_ids, floor_gaps and
// command_fingerprints, in that order; a workflow claim of an earlier factory may hold skill_pins
// after them (src/workflow-skills.ts: by source ID its commit, content_sha256 and registered skills
// map). A claim's skills are the lists of its steps, recorded in the job's skills event (src/skills.ts);
// a list of the template at a step whose launch takes no skills is not among them (src/workflow.ts
// leaves it out of every layer). A workflow claim also resolves the limits of LIMIT_POLICIES (resolveLimits), writes their
// numbers into workflow.limits and names them in resolved_limits: a launch trusts only the fields
// named there, never another number of workflow.limits, which may be the template's alone. A classic
// claim resolves none. An opted-in workflow claim (limits.calibrated_budget) adds budget_fuse last
// (src/workflow-budget.ts's FrozenBudgetFuse); a classic or opted-out claim has none. A workflow
// claim with a design claim adds design_principles (src/workflow-principles.ts's DesignPrinciples),
// checked on read for its shape and consistency, and refused on a classic job; any other has none. The digest is the lowercase SHA-256 of the payload as
// compact JSON with every object's keys sorted by code unit (arrays keep their order). The
// workflow keeps setting names and credential mappings (destination name to {env} source), never
// an environment value; a registry command is kept as its fingerprint only.
//
// Read back (readWorkflowSnapshot), the file is verified before anything trusts it: opened as a
// regular file with one link, never through a symbolic link, its digest recomputed and its
// payload checked field by field, the workflow by the loader's own checks, skill_pins (when there)
// by its schema and against the workflow's selection (skillPinsProblem), resolved_limits against the
// registered limits, the workflow's own and the job's frozen engine, budget_fuse by its schema and
// against the budget switch and that engine (parseSnapshot). A process keeps what it verified and
// checks the same bytes again only once they are no longer kept (readVerifiedSnapshot).
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, lstat, mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { claudeReviewDecision, type Config, type ReviewsOff } from './config.js';
import { FactoryError } from './errors.js';
import { configDir, type Workspace } from './registry.js';
import { stepLists } from './skills.js';
import { parseFrontMatter, TASK_DIR, type TaskReview } from './task-file.js';
import { type TaskWorkflow, taskWorkflow } from './task-workflow.js';
import { type BuiltWorkflow, type CapCheck, type CheckedLayer, type Diagnostic, type Layer, type LayerHook, type LoadedWorkflow, loadWorkflow, type SkillMembers, validateEffectiveWorkflow, WorkflowError } from './workflow.js';
import { place } from './workflow-graph.js';
import { orderProblems } from './workflow-order.js';
import { type Floor, type FloorReport, validateQualityFloor } from './workflow-quality.js';
import { declaredLimit, factoryLimit, type Group, isGroup, LIMIT_NAMES, type LimitConfig, type LimitName, type Limits, limitSetting, type LimitValue, type Step, type Template } from './workflow-schema.js';
import { type SkillPins, skillPinsProblem, skillPinsSchema } from './workflow-skills.js';
import { budgetFuseSchema, type FrozenBudgetFuse } from './workflow-budget.js';
import { type DesignPrinciples, parseDesignPrinciples } from './workflow-principles.js';
import { checkTaskOverrides, decidesLastReview } from './workspace-engine.js';

export const SNAPSHOT_FILE = 'workflow.snapshot.json';

export type RequiredCheck = string | { any_of: string[] };

export type WorkflowSnapshotV1 = {
  schema_version: 1;
  template_id: string;
  workflow: Template;
  // The tests, e2e and evidence steps that can run on a delivery route, and one group of the
  // reviewers that can, any one of which meets the review; sorted by ID (a group by its first).
  required_check_ids: RequiredCheck[];
  // ['review'] for the gap SF_REVIEW=off allows; [] otherwise.
  floor_gaps: 'review'[];
  // Each registry command a step names, by binding ID: the SHA-256 of its exact UTF-8 bytes, null
  // when the registry has none.
  command_fingerprints: Record<string, string | null>;
  // The skill pins of a workflow claim an earlier factory made (the file's header); no claim writes them.
  skill_pins?: SkillPins;
  // The fields of workflow.limits a workflow claim resolved, in LIMIT_NAMES' order; absent on a
  // classic claim and a snapshot that resolved none.
  resolved_limits?: LimitName[];
  // An opted-in workflow claim's budget fuse (src/workflow-budget.ts); absent on a classic claim and
  // an opted-out one.
  budget_fuse?: FrozenBudgetFuse;
  // A workflow claim's frozen design policy (src/workflow-principles.ts); absent without a design claim.
  design_principles?: DesignPrinciples;
};

// A job's claim: the installed skills' names the settings files' and the Task's skills lists are checked
// against (src/skills.ts's skillMembers), and whether it is a workflow claim, whose limits are resolved.
export interface SnapshotClaim {
  members: SkillMembers;
  workflow: boolean;
}

// Where a resolved limit comes from: the workspace's overlay, the shared settings file, a setting the
// environment sets, the template, or the factory's default.
export type LimitSource = 'overlay' | 'shared' | 'environment' | 'template' | 'default';
export type ResolvedLimit<F extends LimitName = LimitName> = { [N in F]: { field: N; value: LimitValue<N>; source: LimitSource } }[F];

// Each limit of LIMIT_POLICIES resolved on its own, in their order: the overlay's value (overlaid:
// the fields it sets, LoadedWorkflow.overlayLimits; limits: the merged workflow's), else the shared
// settings file's (shared: the fields whose merged value it set), else the setting's when
// Config.sources says the environment sets it (an explicit 0 too; a source not known counts as not
// set), else the template's, else the factory's default.
export function resolveLimits(limits: Limits, overlaid: readonly string[], config: LimitConfig & Pick<Config, 'sources'>, shared: readonly string[] = []): ResolvedLimit[] {
  const resolve = <N extends LimitName>(field: N): ResolvedLimit<N> => {
    const declared = declaredLimit(field, limits);
    if (declared !== undefined && (overlaid.includes(field) || shared.includes(field))) {
      return { field, value: declared, source: overlaid.includes(field) ? 'overlay' : 'shared' };
    }
    if (config.sources?.[limitSetting(field)] === 'environment') {
      return { field, value: factoryLimit(field, config), source: 'environment' };
    }
    return declared !== undefined ? { field, value: declared, source: 'template' } : { field, value: factoryLimit(field, config), source: 'default' };
  };
  return LIMIT_NAMES.map((field) => resolve(field));
}

// The limits a workflow claim freezes for a loaded workflow, each with its source (resolveLimits):
// limits are the effective workflow's (at a claim, as it settled them), the fields the shared settings
// file set are those setIn names it for (none without setIn). The Workflow page shows the next job's by
// this same function.
export function claimLimits(loaded: Pick<LoadedWorkflow, 'shared' | 'setIn' | 'overlayLimits'>, limits: Limits, config: LimitConfig & Pick<Config, 'sources'>): ResolvedLimit[] {
  const shared = LIMIT_NAMES.filter((field) => loaded.shared !== undefined && loaded.setIn?.(['limits', field]) === loaded.shared);
  return resolveLimits(limits, loaded.overlayLimits ?? [], config, shared);
}

// Whether a payload's resolved_limits has the claim's shape: at least one registered limit, each once
// in LIMIT_NAMES' order, each with its value in the workflow's limits.
const resolvedLimitsValid = (value: unknown, limits: Limits): value is LimitName[] => Array.isArray(value) && value.length > 0
  && canonical(value) === canonical(LIMIT_NAMES.filter((name) => value.includes(name))) && (value as LimitName[]).every((name) => limits[name] !== undefined);

const CLASSIC = 'classic';
// The refusal of a route that misses a category; the workspace's own commands with their setting and what to change.
const commandMissed = (check: string, step: string, setting: CommandSetting): string => `Every route to a delivery step must run the workspace's ${check}, and one does not: the step ${step} must run ${setting} of workspaces.json, not a command of a workflow file, and no condition may skip it.`;
const FLOOR_TEXT: Record<Floor, string> = {
  tests: commandMissed('check', 'tests', 'test_command'), e2e: commandMissed('end-to-end check', 'e2e', 'e2e_command'),
  review: 'Every route to a delivery step must run a review; one does not.', evidence: 'Every route to a delivery step must run the evidence check; one does not.',
};

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

// Compact JSON with every object's keys sorted by code unit; undefined fields left out.
export function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => byCodeUnit(a, b));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// The lowercase SHA-256 hex of a value's canonical JSON (UTF-8, no trailing newline).
export function canonicalSha256(value: unknown): string {
  return sha256(canonical(value));
}

// The payload's digest: lowercase SHA-256 hex of its canonical JSON.
export function workflowSnapshotDigest(payload: WorkflowSnapshotV1): string {
  return canonicalSha256(payload);
}

// The job's workflow files read back (the snapshot, src/workflow-checkpoint.ts's checkpoint): each
// refusal a FactoryError coded <kind>_<problem> with its fixed message, never a supplied value.
export type StateKind = 'snapshot' | 'checkpoint';
const STATE_MESSAGES = {
  malformed: 'Workflow state is malformed.',
  linked: 'Workflow state is linked.',
  unsupported: 'Workflow state version is unsupported.',
  mismatch: 'Workflow state does not match.',
  unreadable: 'Workflow state could not be read.',
} as const;
export type StateProblem = keyof typeof STATE_MESSAGES;

export const stateError = (kind: StateKind, problem: StateProblem): FactoryError => new FactoryError(`${kind}_${problem}`, STATE_MESSAGES[problem]);

// A workflow file's bytes: its folder a directory that is not a symbolic link, the file opened
// without following a link (nor blocking on a FIFO) and read only as an opened regular file with
// one link. undefined when the folder or the file is absent; linked for a symbolic link (the
// folder's or the file's) or a hard-linked file; unreadable for anything else that fails.
export async function readStateBytes(path: string, kind: StateKind): Promise<Buffer | undefined> {
  const code = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
  let folder;
  try {
    folder = await lstat(dirname(path));
  } catch (error) {
    if (code(error) === 'ENOENT') {
      return undefined;
    }
    throw stateError(kind, 'unreadable');
  }
  if (folder.isSymbolicLink()) {
    throw stateError(kind, 'linked');
  }
  if (!folder.isDirectory()) {
    throw stateError(kind, 'unreadable');
  }
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (code(error) === 'ENOENT') {
      return undefined;
    }
    throw stateError(kind, code(error) === 'ELOOP' ? 'linked' : 'unreadable');
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw stateError(kind, 'unreadable');
    }
    if (stats.nlink > 1) {
      throw stateError(kind, 'linked');
    }
    return await handle.readFile();
  } catch (error) {
    throw error instanceof FactoryError ? error : stateError(kind, 'unreadable');
  } finally {
    await handle.close();
  }
}

// A workflow file's JSON: strict UTF-8, else malformed.
export function parseStateJson(bytes: Buffer, kind: StateKind): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch { // invalid UTF-8 or JSON: the fixed refusal, without the bytes
    throw stateError(kind, 'malformed');
  }
}

export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
// A lowercase SHA-256 hex digest.
export const SHA256 = /^[0-9a-f]{64}$/;
const PAYLOAD_KEYS = ['schema_version', 'template_id', 'workflow', 'required_check_ids', 'floor_gaps', 'command_fingerprints'] as const;

// A verified snapshot: its digest as written and its payload.
export interface VerifiedSnapshot {
  digest: string;
  payload: WorkflowSnapshotV1;
}

// The snapshot's file checked: {digest, payload} and nothing else; a payload of schema version 1
// (another version: unsupported) whose digest is the one written (else mismatch), the six fields
// only, or those and skill_pins (by its schema, fitting the workflow's selection), the workflow valid on its own (validateEffectiveWorkflow) with the template's ID, each
// required check a step of it (or a group of its steps), floor_gaps at most ['review'], and each
// fingerprint lowercase SHA-256 or null; the fingerprints' bindings exactly those the writer
// fingerprints (fingerprintedCommands), one missing or extra being a mismatch.
// budget_fuse (src/workflow-budget.ts), after the raw digest is verified and the workflow's defaults
// applied: on a workflow whose limits.calibrated_budget is on, by its schema; a fuse on one that is off,
// or on a job claimed on the classic engine, is malformed, and so is a missing one where engine (the
// job's frozen engine) is workflow and the budget on. Without engine, either is accepted.
// resolved_limits (resolvedLimitsValid): another shape, or one on a job claimed on the classic engine,
// is malformed; a missing one is accepted on every engine.
export function parseSnapshot(bytes: Buffer, engine?: SnapshotEngine): VerifiedSnapshot {
  const malformed = (): FactoryError => stateError('snapshot', 'malformed');
  const value = parseStateJson(bytes, 'snapshot');
  if (!isRecord(value) || !hasKeys(value, ['digest', 'payload']) || typeof value.digest !== 'string' || !SHA256.test(value.digest) || !isRecord(value.payload)) {
    throw malformed();
  }
  const payload = value.payload;
  if (payload.schema_version !== 1) {
    throw typeof payload.schema_version === 'number' ? stateError('snapshot', 'unsupported') : malformed();
  }
  if (canonicalSha256(payload) !== value.digest) {
    throw stateError('snapshot', 'mismatch');
  }
  const pinned = Object.hasOwn(payload, 'skill_pins');
  const fused = Object.hasOwn(payload, 'budget_fuse');
  const designed = Object.hasOwn(payload, 'design_principles');
  const limited = Object.hasOwn(payload, 'resolved_limits');
  if (!hasKeys(payload, [...PAYLOAD_KEYS, ...(pinned ? ['skill_pins'] : []), ...(limited ? ['resolved_limits'] : []), ...(fused ? ['budget_fuse'] : []), ...(designed ? ['design_principles'] : [])])) {
    throw malformed();
  }
  const design = designed ? parseDesignPrinciples(payload.design_principles) : undefined;
  if (designed && (design === undefined || engine === 'classic')) {
    throw malformed();
  }
  let workflow: Template;
  try {
    workflow = validateEffectiveWorkflow(payload.workflow, !pinned); // pinless: under the skill rules it was written with
  } catch { // the fixed refusal; the workflow's diagnostics stay out of the state's
    throw malformed();
  }
  const steps = new Set(stepsOf(workflow.flow).map((step) => step.id));
  const checks = payload.required_check_ids;
  const checkValid = (check: unknown): boolean => (typeof check === 'string' ? steps.has(check)
    : isRecord(check) && hasKeys(check, ['any_of']) && Array.isArray(check.any_of) && check.any_of.length > 0 && check.any_of.every((id) => typeof id === 'string' && steps.has(id)));
  const gaps = payload.floor_gaps;
  const prints = payload.command_fingerprints;
  if (payload.template_id !== workflow.id || !Array.isArray(checks) || !checks.every(checkValid)
    || !Array.isArray(gaps) || gaps.length > 1 || !gaps.every((gap) => gap === 'review')
    || !isRecord(prints) || !Object.values(prints).every((print) => print === null || (typeof print === 'string' && SHA256.test(print)))) {
    throw malformed();
  }
  const bound = fingerprintedCommands(workflow).map(([id]) => id);
  if (!hasKeys(prints, bound)) {
    throw stateError('snapshot', 'mismatch');
  }
  const pins = pinned ? skillPinsSchema.safeParse(payload.skill_pins) : undefined;
  if (pins !== undefined && (!pins.success || skillPinsProblem(workflow, pins.data) !== undefined)) {
    throw malformed();
  }
  const resolved = payload.resolved_limits;
  if (limited && (engine === 'classic' || !resolvedLimitsValid(resolved, workflow.limits))) {
    throw malformed();
  }
  const fuse = fused ? budgetFuseSchema.safeParse(payload.budget_fuse) : undefined;
  const budgeted = workflow.limits.calibrated_budget;
  if ((fuse !== undefined && (!fuse.success || !budgeted || engine === 'classic')) || (fuse === undefined && budgeted && engine === 'workflow')) {
    throw malformed();
  }
  return {
    digest: value.digest,
    payload: {
      schema_version: 1, template_id: workflow.id, workflow, required_check_ids: checks as RequiredCheck[], floor_gaps: gaps as 'review'[], command_fingerprints: prints as Record<string, string | null>,
      ...(pins?.success === true ? { skill_pins: pins.data } : {}), ...(limited ? { resolved_limits: resolved as LimitName[] } : {}), ...(fuse?.success === true ? { budget_fuse: fuse.data as FrozenBudgetFuse } : {}), ...(design !== undefined ? { design_principles: design } : {}),
    },
  };
}

// The engine a job was claimed on (job.json's engine, src/execution/workflow-dispatch.ts's jobEngine);
// undefined where the reader does not know it.
export type SnapshotEngine = 'classic' | 'workflow' | undefined;

// The snapshots this process has verified, by the engine asked for (one valid for one engine can be
// malformed for another) and the SHA-256 of the file's bytes; the oldest entry goes first.
const VERIFIED_KEPT = 32;
const verified = new Map<string, VerifiedSnapshot>();

// A JSON value frozen with every object and array in it.
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

// The job's snapshot verified (parseSnapshot, with the job's frozen engine when known); undefined
// when there is none. A FactoryError coded snapshot_<problem> otherwise. The file is read each time;
// bytes still kept for the engine are not verified again, and their readers share one frozen value.
// A refusal is not kept.
export async function readVerifiedSnapshot(jobDir: string, engine?: SnapshotEngine): Promise<VerifiedSnapshot | undefined> {
  const bytes = await readStateBytes(join(jobDir, SNAPSHOT_FILE), 'snapshot');
  if (bytes === undefined) {
    return undefined;
  }
  const key = `${engine ?? ''} ${createHash('sha256').update(bytes).digest('hex')}`;
  const known = verified.get(key);
  if (known !== undefined) {
    return known;
  }
  const snapshot = deepFreeze(parseSnapshot(bytes, engine));
  if (verified.size >= VERIFIED_KEPT) {
    verified.delete(verified.keys().next().value!);
  }
  verified.set(key, snapshot);
  return snapshot;
}

// The job's frozen workflow, verified; undefined when the job has no snapshot.
export async function readWorkflowSnapshot(jobDir: string): Promise<WorkflowSnapshotV1 | undefined> {
  return (await readVerifiedSnapshot(jobDir))?.payload;
}

// Prepared snapshot bytes (workflowSnapshotBytes) with a claim's budget fuse added to the payload and
// the digest computed again over it.
export function fuseSnapshotBytes(bytes: Buffer, fuse: FrozenBudgetFuse): Buffer {
  const { payload } = JSON.parse(bytes.toString('utf8')) as { payload: WorkflowSnapshotV1 };
  const fused: WorkflowSnapshotV1 = { ...payload, budget_fuse: fuse };
  return Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(fused), payload: fused }, null, 2)}\n`, 'utf8');
}

// Prepared snapshot bytes with a design claim's frozen policy added to the payload and the digest
// computed again over it.
export function designSnapshotBytes(bytes: Buffer, policy: DesignPrinciples): Buffer {
  const { payload } = JSON.parse(bytes.toString('utf8')) as { payload: WorkflowSnapshotV1 };
  const designed: WorkflowSnapshotV1 = { ...payload, design_principles: policy };
  return Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(designed), payload: designed }, null, 2)}\n`, 'utf8');
}

// Every step of the flow, depth first.
function stepsOf(group: Group): Step[] {
  return group.children.flatMap((child) => (isGroup(child) ? stepsOf(child) : [child]));
}

const stepById = (workflow: Template, id: string): Step | undefined => stepsOf(workflow.flow).find((step) => step.id === id);

// The e2e steps (marked e2e or bound to the e2e command) removed from every group, with the
// transitions that leave them; references to them that remain are the check's to refuse.
function pruneE2e(workflow: Template): void {
  const commands = workflow.bindings.commands ?? {};
  const isE2e = (step: Step): boolean => {
    const binding = step.command !== undefined && Object.hasOwn(commands, step.command) ? commands[step.command] : undefined;
    return step.floor === 'e2e' || (binding !== undefined && 'setting' in binding && binding.setting === 'e2e_command');
  };
  const pruned = new Set<string>();
  const visit = (group: Group): void => {
    for (let index = group.children.length - 1; index >= 0; index -= 1) {
      const child = group.children[index]!;
      if (isGroup(child)) {
        visit(child);
      } else if (isE2e(child)) {
        pruned.add(child.id);
        group.children.splice(index, 1);
      }
    }
  };
  visit(workflow.flow);
  const transitions = workflow.transitions ?? [];
  for (let index = transitions.length - 1; index >= 0; index -= 1) {
    if (pruned.has(transitions[index]!.from.node)) {
      transitions.splice(index, 1);
    }
  }
}

// Which of the two classic reviews a workflow turns off, by its steps' IDs.
export function reviewsOff(workflow: Template): ReviewsOff {
  return { claude: stepById(workflow, 'claude_review')?.enabled === false, codex: stepById(workflow, 'codex_gate')?.enabled === false };
}

// The merged workflow's reviewers refused for the workflow engine: a review that the Task asks for by
// name (review) and the workflow turns off, else a review round without a reviewer, its Claude review off
// and its gate off by the workflow or by a setting. Each is cited, without coordinates, where the field
// was set last: a file and the field, or the Task and its entry.
function checkReviewers(loaded: BuiltWorkflow, task: TaskWorkflow, config: Config, review: TaskReview | undefined): void {
  const off = reviewsOff(loaded.workflow);
  const setAt = (id: 'claude_review' | 'codex_gate'): Pick<Diagnostic, 'file' | 'path'> => {
    const label = loaded.setIn([...place(loaded.workflow.flow).find(({ node }) => node.id === id)!.path, 'enabled'])!;
    const own = label === loaded.task ? task.overrides.findLast(({ step, field }) => step === id && field === 'enabled') : undefined;
    return { file: label, path: own === undefined ? `steps.${id}.enabled` : `overrides entry ${own.entry}` };
  };
  if (review !== undefined && off[review]) {
    throw new WorkflowError([{ ...setAt(review === 'claude' ? 'claude_review' : 'codex_gate'), message: `The Task asks for this review (review: ${review}), but the job's workflow turns it off. Change one of the two.` }]);
  }
  if (off.claude && (off.codex || !config.gate.on)) {
    const gate = setAt('codex_gate');
    const by = off.codex || config.gate.on ? `${gate.file}: ${gate.path}` : config.gate.reason;
    throw new WorkflowError([{ ...setAt('claude_review'), message: `No review is left: the Claude review is off here, and the Codex gate is off too (${by}). The last review does not replace them.` }]);
  }
}

// The classic reviewers' availability in one layer's merged workflow.
type Reviewers = { claude: boolean; codex: boolean };

// The floor's facts for a layer, from its merged workflow, its reviewers' flags, the config and the
// registry. The last review: as the job's will be (lastReviewSkills), by the layer's list at
// last_review where it has one, else by the workspace's last_review_skill.
function floorFacts(workflow: Template, { claude, codex }: Reviewers, config: Config, workspace: Workspace): Map<string, boolean> {
  const listed = stepLists(workflow).last_review;
  const facts = new Map<string, boolean>([
    ['review_enabled', config.review], ['claude_review_eligible', claude],
    ['last_review_configured', listed === undefined ? workspace.lastReviewSkill !== undefined : listed.length > 0], ['e2e_configured', workspace.e2eCommand !== undefined],
  ]);
  if (!codex || !claude) {
    facts.set('gate_eligible', codex);
  }
  return facts;
}

type Layers = (hook: LayerHook) => CheckedLayer[];
// Each layer as settled, its floor's facts and its floor's report, in layer order.
export type Settled = { layers: CheckedLayer[]; facts: ReadonlyMap<string, boolean>[]; reports: FloorReport[] };

// Every layer settled under config: the classic reviewers' flags (written into a classic
// workflow), the e2e steps pruned without an e2e command, each layer checked again and its floor
// validated. onWorkflow: for the workflow engine, whose Claude review is decided with what the layer
// turns off and its reviews.claude_review, and whose gate ends up, once the floor is validated, with
// the layer's word alone (the file's header).
function settle(layers: Layers, workspace: Workspace, config: Config, review: TaskReview | undefined, onWorkflow: boolean): Settled {
  const flags = new Map<Layer, Reviewers>();
  const gateOff = new Map<Layer, boolean>();
  const settledLayers = layers((workflow, layer) => {
    const claude = stepById(workflow, 'claude_review');
    const codex = stepById(workflow, 'codex_gate');
    const off = reviewsOff(workflow);
    gateOff.set(layer, off.codex);
    const claudeOn = config.review && (onWorkflow ? claudeReviewDecision(config, review, off, workflow.reviews?.claude_review) : claudeReviewDecision(config, review)).claude_review;
    const found = { claude: claude !== undefined && claudeOn && claude.enabled !== false, codex: codex !== undefined && config.review && config.gate.on && codex.enabled !== false };
    flags.set(layer, found);
    if (workflow.id === CLASSIC) {
      if (claude !== undefined) {
        claude.enabled = found.claude;
      }
      if (codex !== undefined) {
        codex.enabled = found.codex;
      }
    }
    if (workspace.e2eCommand === undefined) {
      pruneE2e(workflow);
    }
  });
  const facts = settledLayers.map(({ workflow, layer }) => floorFacts(workflow, flags.get(layer)!, config, workspace));
  const reports = settledLayers.map(({ workflow }, index) => validateQualityFloor(workflow, facts[index]!, workspace.e2eCommand !== undefined));
  for (const { workflow, layer } of onWorkflow && config.review ? settledLayers : []) {
    const codex = workflow.id === CLASSIC ? stepById(workflow, 'codex_gate') : undefined;
    if (codex !== undefined) {
      codex.enabled = !gateOff.get(layer)!;
    }
  }
  return { layers: settledLayers, facts, reports };
}

// The settled workflow's order (src/workflow-order.ts) refused for the workflow engine: the last layer's
// problems, each cited where a file sets the value at fault.
function checkOrder({ layers, facts }: Settled): void {
  const last = layers.at(-1)!;
  const problems = orderProblems(layers.map(({ workflow }) => workflow), facts.at(-1)!);
  if (problems.length > 0) {
    throw new WorkflowError(problems.map(({ path, message }) => last.cite(path, message)));
  }
}

// The first layer at which the same inputs with the review on still miss a check (0 when the
// review's flags make a layer invalid); -1 when they hold the whole floor at every layer.
function missedWithReview(layers: Layers, workspace: Workspace, config: Config, review: TaskReview | undefined, onWorkflow: boolean): number {
  try {
    return settle(layers, workspace, { ...config, review: true }, review, onWorkflow).reports.findIndex((report) => report.gaps.length > 0);
  } catch (error) {
    if (error instanceof WorkflowError) {
      return 0;
    }
    throw error;
  }
}

// The checks a delivery route can run, as required_check_ids orders them.
function requiredChecks(report: FloorReport): RequiredCheck[] {
  const reviewers = [...report.eligible.review].sort(byCodeUnit);
  const checks: RequiredCheck[] = [...report.eligible.tests, ...report.eligible.e2e, ...report.eligible.evidence, ...(reviewers.length > 0 ? [{ any_of: reviewers }] : [])];
  const key = (check: RequiredCheck): string => (typeof check === 'string' ? check : check.any_of[0]!);
  return checks.sort((a, b) => byCodeUnit(key(a), key(b)));
}

type CommandSetting = 'test_command' | 'e2e_command';

// The command bindings a snapshot fingerprints: each one a step of the workflow names that is a
// registry command (a setting), with its setting, by binding ID in code-unit order.
function fingerprintedCommands(workflow: Template): Array<[string, CommandSetting]> {
  const commands = workflow.bindings.commands ?? {};
  return [...new Set(stepsOf(workflow.flow).flatMap((step) => (step.command === undefined ? [] : [step.command])))].sort(byCodeUnit).flatMap((id) => {
    const binding = Object.hasOwn(commands, id) ? commands[id] : undefined;
    return binding !== undefined && 'setting' in binding ? [[id, binding.setting] as [string, CommandSetting]] : [];
  });
}

// The registry commands the workflow's steps name, fingerprinted, by binding ID in code-unit order.
function fingerprints(workflow: Template, workspace: Workspace): Record<string, string | null> {
  const found: Record<string, string | null> = {};
  for (const [id, setting] of fingerprintedCommands(workflow)) {
    const text = setting === 'test_command' ? workspace.testCommand : workspace.e2eCommand;
    found[id] = text === undefined ? null : sha256(text);
  }
  return found;
}

// The Task file's label in a claim's diagnostics, by the ticket its text names.
export function taskLabel(content: string): string {
  const ticket = parseFrontMatter(content)?.get('ticket');
  return ticket === undefined ? 'Task file' : `${TASK_DIR}/${ticket}.md`;
}

// The workspace's effective workflow from the Task's text (content) and its review key, checked at
// every layer, each layer settled and its quality floor validated: the loaded workflow, the settled
// layers with their floor reports, and the floor gaps allowed. source: the settings folder
// (configDir() by default), the text of the overlay and that of the shared settings file to check
// instead of their files' (loadWorkflow's supplied), the plan revision's cap check (loadWorkflow's caps: the editor's; a job's snapshot
// passes none), the installed skills' names (loadWorkflow's members: a claim's, the editor's), what
// the Task asks, to take instead of its text's (a claim's, validateClaim), and whether it is checked for
// the workflow engine (workflow: a claim's engine, the workspace's in the editor), which also has its
// reviewers checked first, with the review on (checkReviewers), and the order of its steps before the
// floor is reported (checkOrder). A WorkflowError carries the diagnostics (the file, the field or the Task's entry, the reason), never
// a supplied value.
export async function validateWorkflowLayers(
  workspace: Workspace, config: Config, content: string, review: TaskReview | undefined, source?: { configRoot: string; overlay?: { text?: string; shared?: string }; caps?: CapCheck; members?: SkillMembers; task?: TaskWorkflow; workflow?: boolean },
): Promise<{ loaded: BuiltWorkflow; settled: Settled; floorGaps: WorkflowSnapshotV1['floor_gaps'] }> {
  const task = source?.task ?? taskWorkflow(content, taskLabel(content));
  const loaded = await loadWorkflow(workspace.name, source?.configRoot ?? configDir(), task, source?.overlay, source?.caps, source?.members);
  const onWorkflow = source?.workflow === true;
  if (onWorkflow && config.review) {
    checkReviewers(loaded, task, config, review);
  }
  const settled = settle(loaded.layers, workspace, config, review, onWorkflow);
  if (onWorkflow) {
    checkOrder(settled);
  }
  const reviewGap = settled.reports.some((report) => report.gaps.some((gap) => gap.floor === 'review'));
  const othersHold = settled.reports.every((report) => report.gaps.every((gap) => gap.floor === 'review'));
  // With SF_REVIEW=off every classic layer misses the review; the gap is allowed when the review on
  // closes it, and otherwise cited at the first layer the review on does not close.
  const missed = reviewGap && othersHold && !config.review && loaded.workflow.id === CLASSIC ? missedWithReview(loaded.layers, workspace, config, review, onWorkflow) : 0;
  const allowed = reviewGap && missed < 0;
  const reviewFrom = allowed ? settled.layers.length : settled.reports.slice(missed).some((report) => report.gaps.some((gap) => gap.floor === 'review')) ? missed : 0;
  // Each category missed and not allowed is cited at the first layer that misses it: the
  // template's at the delivery step reached, the shared file's, an overlay's or the Task's as a whole.
  const cited = new Set<Floor>();
  const diagnostics: Diagnostic[] = [];
  settled.reports.forEach((report, index) => {
    const { layer, label } = settled.layers[index]!;
    for (const gap of report.gaps.filter((item) => !cited.has(item.floor) && !(item.floor === 'review' && index < reviewFrom))) {
      cited.add(gap.floor);
      diagnostics.push({
        file: label, path: layer === 'template' ? gap.path.join('.') : layer === 'task' ? 'overrides' : '(root)',
        message: FLOOR_TEXT[gap.floor],
      });
    }
  });
  if (diagnostics.length > 0) {
    throw new WorkflowError(diagnostics);
  }
  return { loaded, settled, floorGaps: allowed ? ['review'] : [] };
}

// A claim's layers validated (validateWorkflowLayers, the files' and the Task's skills checked against the installed
// ones), then the Task's overrides judged (checkTaskOverrides) on the files of that same load, the one
// the snapshot freezes: a file changed since the claim selected its engine lets nothing through. A Task
// refused with overrides of the last review is read once more without them, never to be frozen: a fault
// found then is the refusal, since theirs comes after every other fault; else they are refused, though
// they alone brought a fault (a skill not installed, the files' only review turned off). Where that read
// refuses nothing, the first refusal stands.
async function validateClaim(workspace: Workspace, config: Config, content: string, review: TaskReview | undefined, configRoot: string, claim: SnapshotClaim): ReturnType<typeof validateWorkflowLayers> {
  const task = taskWorkflow(content, taskLabel(content));
  const judged = async (overrides: TaskWorkflow['overrides']): ReturnType<typeof validateWorkflowLayers> => {
    const found = await validateWorkflowLayers(workspace, config, content, review, { configRoot, members: claim.members, task: { ...task, overrides }, workflow: claim.workflow });
    const files = found.loaded.layers().findLast(({ layer }) => layer !== 'task')!.workflow;
    checkTaskOverrides(claim.workflow ? 'workflow' : 'classic', task, files);
    return found;
  };
  return judged(task.overrides).catch(async (error: unknown) => {
    const others = task.overrides.filter((override) => !decidesLastReview(override));
    if (others.length < task.overrides.length) {
      await judged(others);
    }
    throw error;
  });
}

// The bytes of workflow.snapshot.json for a job of the workspace from the Task's text (content)
// and its review key: the effective workflow checked at every layer, settled and validated
// (validateWorkflowLayers). claim: also each layer's skills and the Task's overrides (validateClaim)
// and, for a workflow claim, the limits resolved and frozen (claimLimits, resolved_limits); a classic
// claim's are as merged. A WorkflowError carries the diagnostics; an override the claim may not have is
// a FactoryError (workflow_routing_variant).
export async function prepareWorkflowSnapshot(workspace: Workspace, config: Config, content: string, review: TaskReview | undefined, configRoot: string = configDir(), claim?: SnapshotClaim): Promise<Buffer> {
  const { loaded, settled, floorGaps } = claim === undefined
    ? await validateWorkflowLayers(workspace, config, content, review, { configRoot })
    : await validateClaim(workspace, config, content, review, configRoot, claim);
  const workflow = settled.layers.at(-1)!.workflow;
  const report = settled.reports.at(-1)!;
  if (claim?.workflow !== true) {
    return workflowSnapshotBytes(workflow, report, floorGaps, workspace);
  }
  return workflowSnapshotBytes(workflow, report, floorGaps, workspace, claimLimits(loaded, workflow.limits, config));
}

// The file's bytes from the settled workflow, its floor report and gaps, and a workflow claim's
// resolved limits, whose values replace the workflow's. The template's planning (the stages before the job) and landing (those
// after it, with the workspace's messages) are left out before the payload is serialized and hashed: the
// job never runs them, and a difference in them alone gives the same bytes and digest.
export function workflowSnapshotBytes(settled: Template, report: FloorReport, floorGaps: WorkflowSnapshotV1['floor_gaps'], workspace: Workspace, limits?: readonly ResolvedLimit[]): Buffer {
  const { planning: _planning, landing: _landing, ...merged } = settled;
  const workflow: Template = limits === undefined ? merged : { ...merged, limits: { ...merged.limits, ...Object.fromEntries(limits.map(({ field, value }) => [field, value])) } };
  const payload: WorkflowSnapshotV1 = {
    schema_version: 1, template_id: workflow.id, workflow, required_check_ids: requiredChecks(report), floor_gaps: floorGaps, command_fingerprints: fingerprints(workflow, workspace),
    ...(limits !== undefined ? { resolved_limits: limits.map(({ field }) => field) } : {}),
  };
  return Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`, 'utf8');
}

// Publishes the prepared bytes in the job's folder, made (mode 0o700) when missing: written whole
// to a temporary file (0o600) and renamed over workflow.snapshot.json.
export async function writeWorkflowSnapshot(jobDir: string, bytes: Buffer): Promise<void> {
  await mkdir(jobDir, { recursive: true, mode: 0o700 });
  await writeFileAtomic(join(jobDir, SNAPSHOT_FILE), bytes, 0o600);
}
