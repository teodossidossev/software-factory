// Freeze a job's effective workflow at claim time (ADR 0006, "Snapshot and restart").
// Settings and Task edits leave the saved snapshot intact. Restart takes a new snapshot.
// workflow.snapshot.json is UTF-8 JSON with two-space indentation and a final LF.
// The digest covers the canonical payload. Registry commands are stored only as fingerprints,
// and credential bindings keep environment names without their values.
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
import { type BuiltWorkflow, type CapCheck, type CheckedLayer, type Diagnostic, type Layer, type LayerHook, type LoadedWorkflow, loadWorkflow, type SkillMembers, type SuppliedSources, validateEffectiveWorkflow, WorkflowError } from './workflow.js';
import { place } from './workflow-graph.js';
import { orderProblems } from './workflow-order.js';
import { type Floor, type FloorReport, validateQualityFloor } from './workflow-quality.js';
import { declaredLimit, factoryLimit, type Group, isGroup, LIMIT_NAMES, type LimitConfig, type LimitName, type Limits, limitSetting, type LimitValue, SAVED_LIMIT_NAMES, type SavedLimitName, type Step, type Template } from './workflow-schema.js';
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
  // Eligible reviewers share one any_of check. Sort by ID, using the first ID for the group.
  required_check_ids: RequiredCheck[];
  // ['review'] for an allowed gap. [] means no gap.
  floor_gaps: 'review'[];
  // SHA-256 of exact UTF-8 bytes by binding ID. Null means the registry supplies no command.
  command_fingerprints: Record<string, string | null>;
  skill_pins?: SkillPins;
  // Trust only the listed workflow.limits fields as frozen values. Order follows SAVED_LIMIT_NAMES. A
  // saved snapshot is handed back as it is, also with the names in it that are no limits of a job.
  resolved_limits?: SavedLimitName[];
  budget_fuse?: FrozenBudgetFuse;
  design_principles?: DesignPrinciples;
};

export interface SnapshotClaim {
  members: SkillMembers;
}

export type LimitSource = 'overlay' | 'shared' | 'environment' | 'template' | 'default';
export type ResolvedLimit<F extends LimitName = LimitName> = { [N in F]: { field: N; value: LimitValue<N>; source: LimitSource } }[F];

// Prefer workspace overrides, then shared overrides, then explicit environment settings, including
// zero. Fall back to the template or factory default if none set the limit.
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

// Use the last setter of each limit to distinguish shared overrides from template defaults.
export function claimLimits(loaded: Pick<LoadedWorkflow, 'shared' | 'setIn' | 'overlayLimits'>, limits: Limits, config: LimitConfig & Pick<Config, 'sources'>): ResolvedLimit[] {
  const shared = LIMIT_NAMES.filter((field) => loaded.shared !== undefined && loaded.setIn?.(['limits', field]) === loaded.shared);
  return resolveLimits(limits, loaded.overlayLimits ?? [], config, shared);
}

const resolvedLimitsValid = (value: unknown, limits: Limits): value is SavedLimitName[] => Array.isArray(value) && value.length > 0
  && canonical(value) === canonical(SAVED_LIMIT_NAMES.filter((name) => value.includes(name))) && (value as SavedLimitName[]).every((name) => limits[name] !== undefined);

const CLASSIC = 'classic';
const commandMissed = (check: string, step: string, setting: CommandSetting): string => `Every route to a delivery step must run the workspace's ${check}, and one does not: the step ${step} must run ${setting} of workspaces.json, not a command of a workflow file, and no condition may skip it.`;
const FLOOR_TEXT: Record<Floor, string> = {
  tests: commandMissed('check', 'tests', 'test_command'), e2e: commandMissed('end-to-end check', 'e2e', 'e2e_command'),
  review: 'Every route to a delivery step must run a review; one does not.', evidence: 'Every route to a delivery step must run the evidence check; one does not.',
};

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

// Compact JSON sorts object keys by code unit, omits undefined fields and preserves array order.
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

// Hash canonical UTF-8 JSON without a trailing newline.
export function canonicalSha256(value: unknown): string {
  return sha256(canonical(value));
}

export function workflowSnapshotDigest(payload: WorkflowSnapshotV1): string {
  return canonicalSha256(payload);
}

export type StateKind = 'snapshot' | 'checkpoint';
const STATE_MESSAGES = {
  malformed: 'Workflow state is malformed.',
  linked: 'Workflow state is linked.',
  unsupported: 'Workflow state version is unsupported.',
  mismatch: 'Workflow state does not match.',
  unreadable: 'Workflow state could not be read.',
} as const;
export type StateProblem = keyof typeof STATE_MESSAGES;

// Use fixed errors so state contents never leak through diagnostics.
export const stateError = (kind: StateKind, problem: StateProblem): FactoryError => new FactoryError(`${kind}_${problem}`, STATE_MESSAGES[problem]);

// Undefined means the file or its parent is missing. Reject a symlink at either path or a file
// with extra hard links as linked. The nonblocking open lets us reject FIFOs safely.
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

export function parseStateJson(bytes: Buffer, kind: StateKind): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch { // Report invalid UTF-8 or JSON without exposing the bytes.
    throw stateError(kind, 'malformed');
  }
}

export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
export const SHA256 = /^[0-9a-f]{64}$/;
const PAYLOAD_KEYS = ['schema_version', 'template_id', 'workflow', 'required_check_ids', 'floor_gaps', 'command_fingerprints'] as const;

export interface VerifiedSnapshot {
  digest: string;
  payload: WorkflowSnapshotV1;
}

// Check the digest on the saved payload before validation applies defaults.
// A calibrated budget requires a fuse when the run records engine: workflow. With no engine
// argument the fuse is optional. A present fuse requires the budget to be enabled.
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
    // Accept pinless snapshots under the schema that allows skills on non-agent steps.
    workflow = validateEffectiveWorkflow(payload.workflow, !pinned);
  } catch { // Invalid workflow. Keep its diagnostics out of the state error.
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
      ...(pins?.success === true ? { skill_pins: pins.data } : {}), ...(limited ? { resolved_limits: resolved as SavedLimitName[] } : {}), ...(fuse?.success === true ? { budget_fuse: fuse.data as FrozenBudgetFuse } : {}), ...(design !== undefined ? { design_principles: design } : {}),
    },
  };
}

// Undefined means the reader has no engine information to enforce.
export type SnapshotEngine = 'classic' | 'workflow' | undefined;

const VERIFIED_KEPT = 32;
const verified = new Map<string, VerifiedSnapshot>();

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

// Reread the file each time. Share a frozen value for verified bytes and the same engine argument,
// since engine-specific checks may reject identical bytes. Undefined means the snapshot is absent.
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

export async function readWorkflowSnapshot(jobDir: string): Promise<WorkflowSnapshotV1 | undefined> {
  return (await readVerifiedSnapshot(jobDir))?.payload;
}

export function fuseSnapshotBytes(bytes: Buffer, fuse: FrozenBudgetFuse): Buffer {
  const { payload } = JSON.parse(bytes.toString('utf8')) as { payload: WorkflowSnapshotV1 };
  const fused: WorkflowSnapshotV1 = { ...payload, budget_fuse: fuse };
  return Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(fused), payload: fused }, null, 2)}\n`, 'utf8');
}

export function designSnapshotBytes(bytes: Buffer, policy: DesignPrinciples): Buffer {
  const { payload } = JSON.parse(bytes.toString('utf8')) as { payload: WorkflowSnapshotV1 };
  const designed: WorkflowSnapshotV1 = { ...payload, design_principles: policy };
  return Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(designed), payload: designed }, null, 2)}\n`, 'utf8');
}

function stepsOf(group: Group): Step[] {
  return group.children.flatMap((child) => (isGroup(child) ? stepsOf(child) : [child]));
}

const stepById = (workflow: Template, id: string): Step | undefined => stepsOf(workflow.flow).find((step) => step.id === id);

// Leave references into pruned steps for validation to reject.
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

export function reviewsOff(workflow: Template): ReviewsOff {
  return { claude: stepById(workflow, 'claude_review')?.enabled === false, codex: stepById(workflow, 'codex_gate')?.enabled === false };
}

// Cite the file or Task override that last set the rejected reviewer flag.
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

type Reviewers = { claude: boolean; codex: boolean };

function floorFacts(workflow: Template, { claude, codex }: Reviewers, config: Config, workspace: Workspace): Map<string, boolean> {
  const listed = stepLists(workflow).last_review;
  const facts = new Map<string, boolean>([
    ['review_enabled', config.review], ['claude_review_eligible', claude],
    ['last_review_configured', listed === undefined ? workspace.lastReviewSkill !== undefined : listed.length > 0], ['e2e_configured', workspace.e2eCommand !== undefined],
  ]);
  // In a joint round, the iteration's gate decision can skip Codex.
  if (!codex || !claude) {
    facts.set('gate_eligible', codex);
  }
  return facts;
}

type Layers = (hook: LayerHook) => CheckedLayer[];
export type Settled = { layers: CheckedLayer[]; facts: ReadonlyMap<string, boolean>[]; reports: FloorReport[] };

function settle(layers: Layers, workspace: Workspace, config: Config, review: TaskReview | undefined): Settled {
  const flags = new Map<Layer, Reviewers>();
  const gateOff = new Map<Layer, boolean>();
  const settledLayers = layers((workflow, layer) => {
    const claude = stepById(workflow, 'claude_review');
    const codex = stepById(workflow, 'codex_gate');
    const off = reviewsOff(workflow);
    gateOff.set(layer, off.codex);
    const claudeOn = config.review && claudeReviewDecision(config, review, off, workflow.reviews?.claude_review).claude_review;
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
  // With review on, restore each layer's gate flag after checking the floor with current config.
  // Each round reads live gate settings, so turning the gate back on can affect the next round.
  for (const { workflow, layer } of config.review ? settledLayers : []) {
    const codex = workflow.id === CLASSIC ? stepById(workflow, 'codex_gate') : undefined;
    if (codex !== undefined) {
      codex.enabled = !gateOff.get(layer)!;
    }
  }
  return { layers: settledLayers, facts, reports };
}

function checkOrder({ layers, facts }: Settled): void {
  const last = layers.at(-1)!;
  const problems = orderProblems(layers.map(({ workflow }) => workflow), facts.at(-1)!);
  if (problems.length > 0) {
    throw new WorkflowError(problems.map(({ path, message }) => last.cite(path, message)));
  }
}

// With review on, -1 means every layer meets the floor. Invalid layers are reported as index 0.
function missedWithReview(layers: Layers, workspace: Workspace, config: Config, review: TaskReview | undefined): number {
  try {
    return settle(layers, workspace, { ...config, review: true }, review).reports.findIndex((report) => report.gaps.length > 0);
  } catch (error) {
    if (error instanceof WorkflowError) {
      return 0;
    }
    throw error;
  }
}

function requiredChecks(report: FloorReport): RequiredCheck[] {
  const reviewers = [...report.eligible.review].sort(byCodeUnit);
  const checks: RequiredCheck[] = [...report.eligible.tests, ...report.eligible.e2e, ...report.eligible.evidence, ...(reviewers.length > 0 ? [{ any_of: reviewers }] : [])];
  const key = (check: RequiredCheck): string => (typeof check === 'string' ? check : check.any_of[0]!);
  return checks.sort((a, b) => byCodeUnit(key(a), key(b)));
}

type CommandSetting = 'test_command' | 'e2e_command';

function fingerprintedCommands(workflow: Template): Array<[string, CommandSetting]> {
  const commands = workflow.bindings.commands ?? {};
  return [...new Set(stepsOf(workflow.flow).flatMap((step) => (step.command === undefined ? [] : [step.command])))].sort(byCodeUnit).flatMap((id) => {
    const binding = Object.hasOwn(commands, id) ? commands[id] : undefined;
    return binding !== undefined && 'setting' in binding ? [[id, binding.setting] as [string, CommandSetting]] : [];
  });
}

function fingerprints(workflow: Template, workspace: Workspace): Record<string, string | null> {
  const found: Record<string, string | null> = {};
  for (const [id, setting] of fingerprintedCommands(workflow)) {
    const text = setting === 'test_command' ? workspace.testCommand : workspace.e2eCommand;
    found[id] = text === undefined ? null : sha256(text);
  }
  return found;
}

export function taskLabel(content: string): string {
  const ticket = parseFrontMatter(content)?.get('ticket');
  return ticket === undefined ? 'Task file' : `${TASK_DIR}/${ticket}.md`;
}

// Reviewer and order errors take precedence over floor gaps.
// Supplied workflow texts and parsed Task settings take precedence over loading and parsing them.
export async function validateWorkflowLayers(
  workspace: Workspace, config: Config, content: string, review: TaskReview | undefined, source?: { configRoot: string; overlay?: SuppliedSources | undefined; caps?: CapCheck; members?: SkillMembers; task?: TaskWorkflow },
): Promise<{ loaded: BuiltWorkflow; settled: Settled; floorGaps: WorkflowSnapshotV1['floor_gaps'] }> {
  const task = source?.task ?? taskWorkflow(content, taskLabel(content));
  const loaded = await loadWorkflow(workspace.name, source?.configRoot ?? configDir(), task, source?.overlay, source?.caps, source?.members);
  // A complete definition has no review, so there is no reviewer to check. An own file of differences
  // has those of its template.
  if (config.review && loaded.complete !== true) {
    checkReviewers(loaded, task, config, review);
  }
  const settled = settle(loaded.layers, workspace, config, review);
  checkOrder(settled);
  const reviewGap = settled.reports.some((report) => report.gaps.some((gap) => gap.floor === 'review'));
  const othersHold = settled.reports.every((report) => report.gaps.every((gap) => gap.floor === 'review'));
  // For classic.yaml, allow a review-off gap only if other checks hold and turning review back on
  // closes every gap.
  const missed = reviewGap && othersHold && !config.review && loaded.workflow.id === CLASSIC ? missedWithReview(loaded.layers, workspace, config, review) : 0;
  const allowed = reviewGap && missed < 0;
  const reviewFrom = allowed ? settled.layers.length : settled.reports.slice(missed).some((report) => report.gaps.some((gap) => gap.floor === 'review')) ? missed : 0;
  // Use the review-on check to locate review gaps that the global switch alone cannot explain.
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

// Retry layer validation without last-review overrides so unrelated layer errors surface first.
// Routing checks still use the original Task. If the retry succeeds, keep the first refusal.
async function validateClaim(workspace: Workspace, config: Config, content: string, review: TaskReview | undefined, configRoot: string, claim: SnapshotClaim, supplied?: SuppliedSources, caps?: CapCheck): ReturnType<typeof validateWorkflowLayers> {
  const task = taskWorkflow(content, taskLabel(content));
  const judged = async (overrides: TaskWorkflow['overrides']): ReturnType<typeof validateWorkflowLayers> => {
    const found = await validateWorkflowLayers(workspace, config, content, review, { configRoot, overlay: supplied, ...(caps === undefined ? {} : { caps }), members: claim.members, task: { ...task, overrides } });
    const files = found.loaded.layers().findLast(({ layer }) => layer !== 'task')!.workflow;
    checkTaskOverrides(task, files);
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

// The workflow that a Task would get, and the snapshot that its claim would freeze. The caller asks
// verifyClaimHooks or claimHookProblem about the hooks of that snapshot. A claim also freezes
// resolved limits and checks routing overrides and skill membership. No claim of a job passes caps:
// they are for the check of a file.
export async function prepareClaim(workspace: Workspace, config: Config, content: string, review: TaskReview | undefined, configRoot: string, claim?: SnapshotClaim, supplied?: SuppliedSources, caps?: CapCheck): Promise<{ loaded: BuiltWorkflow; snapshot: Buffer }> {
  const { loaded, settled, floorGaps } = claim === undefined
    ? await validateWorkflowLayers(workspace, config, content, review, { configRoot, overlay: supplied, ...(caps === undefined ? {} : { caps }) })
    : await validateClaim(workspace, config, content, review, configRoot, claim, supplied, caps);
  const workflow = settled.layers.at(-1)!.workflow;
  const report = settled.reports.at(-1)!;
  return { loaded, snapshot: workflowSnapshotBytes(workflow, report, floorGaps, workspace, claim === undefined ? undefined : claimLimits(loaded, workflow.limits, config)) };
}

export async function prepareWorkflowSnapshot(workspace: Workspace, config: Config, content: string, review: TaskReview | undefined, configRoot: string = configDir(), claim?: SnapshotClaim): Promise<Buffer> {
  return (await prepareClaim(workspace, config, content, review, configRoot, claim)).snapshot;
}

// Exclude planning, landing and the description so edits to them cannot change the run's snapshot
// digest.
export function workflowSnapshotBytes(settled: Template, report: FloorReport, floorGaps: WorkflowSnapshotV1['floor_gaps'], workspace: Workspace, limits?: readonly ResolvedLimit[]): Buffer {
  const { planning: _planning, landing: _landing, description: _description, ...merged } = settled;
  const workflow: Template = limits === undefined ? merged : { ...merged, limits: { ...merged.limits, ...Object.fromEntries(limits.map(({ field, value }) => [field, value])) } };
  const payload: WorkflowSnapshotV1 = {
    schema_version: 1, template_id: workflow.id, workflow, required_check_ids: requiredChecks(report), floor_gaps: floorGaps, command_fingerprints: fingerprints(workflow, workspace),
    ...(limits !== undefined ? { resolved_limits: limits.map(({ field }) => field) } : {}),
  };
  return Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`, 'utf8');
}

// Publish by atomic rename so readers see a complete snapshot.
export async function writeWorkflowSnapshot(jobDir: string, bytes: Buffer): Promise<void> {
  await mkdir(jobDir, { recursive: true, mode: 0o700 });
  await writeFileAtomic(join(jobDir, SNAPSHOT_FILE), bytes, 0o600);
}
