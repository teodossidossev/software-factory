// Workflow file schemas for templates, settings overlays and workspaces' own workflows.
// The same input schemas generate workflows/workflow-v1.schema.json.
// Job graph and binding checks also run in workflow-graph.ts.
import { z } from 'zod';
import { type CodexEffort, type Config, DEFAULT_TOOL_STALL_MIN, type ReviewEffort, type SourcedSetting } from './config.js';
import { MAX_OWN_FILES, MAX_OWN_PATH, OWN_FILES_LIST, OWN_FILE_PATH, OWN_PATH_PATTERN, pathClash } from './own-files.js';
import { MAX_REVISION_ROUNDS } from './registry.js';

const SCHEMA_ID = 'urn:software-factory:workflow:v1';
export const ID_PATTERN = /^[a-z][a-z0-9_-]*$/;
// A job step's literal model wins over the setting named by its action's settings.model.
// Null or omission uses that setting. Without a configured model, the executor uses its default.
export const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*(?:\[[A-Za-z0-9._-]+\])?$/;

export const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const satisfies readonly CodexEffort[];
export const CLAUDE_EFFORTS = [...CODEX_EFFORTS, 'max'] as const satisfies readonly ReviewEffort[];

const EXECUTOR_KINDS = ['agent', 'command', 'builtin', 'human'] as const;
const STATUSES = ['pass', 'findings', 'fail', 'needs_human'] as const;
export const FLOORS = ['tests', 'e2e', 'review', 'evidence'] as const;
const COMMAND_SETTINGS = ['test_command', 'e2e_command'] as const;
// Patches replace each field whole. Empty skills clear the inherited list.
export const PATCH_FIELDS = ['executor', 'action', 'model', 'effort', 'timeout_ms', 'skills', 'principles', 'budget', 'when', 'session', 'escalate', 'enabled', 'command', 'lock', 'ports', 'hooks', 'findings',
  'title', 'template',
] as const;

// Hook scripts live at hooks/<script>.sh under the settings root.
// The generated JSON Schema keeps the pattern source without regex flags.
export const HOOK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_HOOK_TIMEOUT_MS = 60_000;

const id = z.string().regex(ID_PATTERN);
const ids = z.array(id);
const status = z.enum(STATUSES);
const positiveInt = z.int().positive();
const text = z.string().min(1);
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

const distinct = (values: readonly unknown[]): boolean => new Set(values).size === values.length;

// Register IDs for recursive schemas here so the generated JSON Schema can reuse them in $defs.
const definitions = z.registry<{ id?: string; uniqueItems?: true; minProperties?: 1; maxLength?: number; default?: number; type?: 'string'; description?: string }>();

// Keep the severities worst first. A findings result without either counts as a pass.
export const BLOCKING_SEVERITIES = ['blocker', 'major'] as const;
export type BlockingSeverity = (typeof BLOCKING_SEVERITIES)[number];

// blocking_severity matches the result's worst blocking finding. A blocker masks a major.
export type Predicate =
  | { fact: string; equals: boolean }
  | { result: string; status: Status; blocking_severity?: BlockingSeverity }
  | { all: Predicate[] }
  | { any: Predicate[] }
  | { not: Predicate };

const predicateSchema:z.ZodType<Predicate> = z.xor([
  z.strictObject({ fact: id, equals: z.boolean() }),
  z.strictObject({ result: id, status, blocking_severity: z.enum(BLOCKING_SEVERITIES).optional() }),
  z.strictObject({ get all() { return z.array(predicateSchema); } }),
  z.strictObject({ get any() { return z.array(predicateSchema); } }),
  z.strictObject({ get not() { return predicateSchema; } }),
]);

const session = z.xor([z.literal('fresh'), z.strictObject({ resume: id })]);
const budget = z.strictObject({ cost_usd: z.number().optional(), codex_tokens: z.int().optional() });
const ports = z.array(z.int().min(1).max(65_535)).refine(distinct, 'Ports must be distinct.').register(definitions, { uniqueItems: true });
// A job's skill step runs right before or right after Implement. A planning skill step runs with the
// plan check.
export const OWN_STEP_HANDLER = 'skill';
// A shell command in one of the two rows beside Implement or in a workflow of the workspace's own steps
// alone.
export const OWN_COMMAND_HANDLER = 'run';
// A question to a person in the same places, whose action is ask. A template's handler ask is
// something else, which no job runs.
export const OWN_QUESTION_HANDLER = 'question';
export const OWN_HANDLERS: readonly string[] = [OWN_STEP_HANDLER, OWN_COMMAND_HANDLER, OWN_QUESTION_HANDLER];
export const isOwnHandler = (handler: string | undefined): boolean => handler !== undefined && OWN_HANDLERS.includes(handler);
// These are action handlers. The step IDs may differ.
export const SKILL_STEPS = ['implement', 'fix', 'mr_text', 'claude_review', 'codex_gate', 'simplify', 'last_review', OWN_STEP_HANDLER] as const;
// Missing findings means fix, and comments before Implement and in a workflow of the workspace's own
// steps alone.
// Job findings can trigger a Fix before review. For a plan step, fix adds findings to the plan check.
// Comments mode records findings without triggering a Fix or changing the plan check verdict.
export const FIX_OR_COMMENTS = ['fix', 'comments'] as const;
// With fail the step judges: a comment of the kind change fails it.
export const OWN_STEP_FINDINGS = [...FIX_OR_COMMENTS, 'fail'] as const;
const OWN_JUDGE_PLACE = 'findings: fail stands only before implement and in a workflow that has the workspace\'s own steps alone. Here use findings: fix, which';
export const OWN_JUDGE_ONLY = { job: `${OWN_JUDGE_PLACE} sends the comments to a Fix.`, plan: `${OWN_JUDGE_PLACE} adds the comments to the findings of the plan check.` } as const;

export const MESSAGE_HANDLER = 'message';
export const MERGE_STAGE = 'merge';
// Accept raw message fields here so messageProblems can give field-specific diagnostics.
const messageText = z.unknown().register(definitions, { type: 'string' }).optional();

// An omitted last_review list falls back to the workspace's last_review_skill.
// An explicit empty list skips the last review.
const skills = ids.refine(distinct, 'Skills must be distinct.').register(definitions, { uniqueItems: true });

const PREVIEW_PORTS = { min: 1024, max: 65_535 } as const;
const PREVIEW_TIMEOUTS_MS = { min: 1000, max: 120_000 } as const;
const DEFAULT_PREVIEW_READINESS_PATH = '/';
const DEFAULT_PREVIEW_TIMEOUT_MS = 30_000;
// Spell out control ranges because JSON Schema exports the pattern without flags.
const READINESS_PATH_PATTERN = /^\/(?!\/)[^\s\\?#\x00-\x1f\x7f-\x9f]*$/;
// Preview commands must be shell bindings without credentials.
const previewSchema = z.strictObject({
  command: id,
  // The factory exposes the preview on this loopback port.
  port: z.int().min(PREVIEW_PORTS.min).max(PREVIEW_PORTS.max),
  // Readiness requires a direct 2xx response.
  readiness_path: z.string().regex(READINESS_PATH_PATTERN).default(DEFAULT_PREVIEW_READINESS_PATH),
  timeout_ms: z.int().min(PREVIEW_TIMEOUTS_MS.min).max(PREVIEW_TIMEOUTS_MS.max).default(DEFAULT_PREVIEW_TIMEOUT_MS),
});
export type PreviewPolicy = z.output<typeof previewSchema>;
export const PREVIEW_HANDLER = 'handover';
export const PREVIEW_TARGET_ONLY = 'Only the template\'s builtin handover step takes a preview.';

// Run each hook list in order. The during.started hooks wait for confirmed startup.
const hookId = z.string().regex(HOOK_ID_PATTERN);
const hookList = z.array(hookId).refine(distinct, 'Hooks must be distinct.').register(definitions, { uniqueItems: true });
const stepHooks = z.strictObject({ before: hookList.optional(), during: z.strictObject({ started: hookList.optional() }).optional(), after: hookList.optional() });
export type StepHooks = z.output<typeof stepHooks>;
// The hash covers the script's raw bytes.
const hookBinding = z.strictObject({ script: hookId, sha256: z.string().regex(/^[0-9a-f]{64}$/), timeout_ms: z.int().min(1).max(MAX_HOOK_TIMEOUT_MS) });
export type HookBinding = z.output<typeof hookBinding>;

const stepFields = {
  executor: id,
  action: id,
  model: z.string().regex(MODEL_PATTERN).nullable(),
  effort: text.nullable(),
  timeout_ms: positiveInt.nullable(),
  skills,
  principles: ids,
  budget,
  when: predicateSchema,
  session,
  escalate: z.boolean(),
  enabled: z.boolean(),
  command: id,
  lock: text.nullable(),
  ports,
  hooks: stepHooks,
  findings: z.enum(OWN_STEP_FINDINGS),
  // Only the mr_text handler uses these fields. mrFormProblems validates their contents.
  title: z.string(),
  template: z.string(),
};

// Only a question takes it. choiceProblems in workflow-graph.ts checks which step it names.
const choose = z.string().regex(ID_PATTERN).register(definitions, {
  description: 'Only for a step with the action ask: the ID of an earlier step with the action skill. The page of the job offers the comments of its last visit that ask for a change as drafts to choose from.',
});

const stepSchema =z.strictObject({
  id,
  executor: stepFields.executor,
  action: stepFields.action,
  model: stepFields.model.optional(),
  effort: stepFields.effort.optional(),
  timeout_ms: stepFields.timeout_ms.optional(),
  skills: stepFields.skills.optional(),
  principles: stepFields.principles.optional(),
  budget: stepFields.budget.optional(),
  when: stepFields.when.optional(),
  session: stepFields.session.optional(),
  escalate: stepFields.escalate.optional(),
  optional: z.boolean().optional(),
  enabled: stepFields.enabled.optional(),
  floor: z.enum(FLOORS).optional(),
  command: stepFields.command.optional(),
  lock: stepFields.lock.optional(),
  ports: stepFields.ports.optional(),
  hooks: stepFields.hooks.optional(),
  findings: stepFields.findings.optional(),
  title: stepFields.title.optional(),
  template: stepFields.template.optional(),
  // The to field stores the settings key. The address itself stays in the environment file.
  to: messageText,
  text: messageText,
  choose: choose.optional(),
});

// The files that a command leaves for the steps after it. The byte limit is checked here: the
// generated JSON Schema can only count characters.
const outputPath = z.string(OWN_FILE_PATH).regex(OWN_PATH_PATTERN, OWN_FILE_PATH)
  .refine((path) => Buffer.byteLength(path) <= MAX_OWN_PATH, OWN_FILE_PATH)
  .register(definitions, { maxLength: MAX_OWN_PATH });
const outputPaths = z.array(outputPath, OWN_FILES_LIST).min(1, OWN_FILES_LIST).max(MAX_OWN_FILES, OWN_FILES_LIST)
  .superRefine((paths, context) => {
    paths.forEach((_, index) => {
      const message = pathClash(paths, index);
      if (message !== undefined) context.addIssue({ code: 'custom', path: [index], message });
    });
  }).register(definitions, { uniqueItems: true });
const fileStepSchema = stepSchema.extend({ files: outputPaths.optional() });
const effectiveStepSchema = fileStepSchema.extend({ preview: previewSchema.optional() });

export type Step = z.output<typeof effectiveStepSchema>;
export type Status =(typeof STATUSES)[number];
export type Group<S = Step> = { id: string; kind: 'sequential'; children: Node<S>[] } | { id: string; kind: 'parallel'; join: 'all_pass'; children: Node<S>[] };
export type Node<S = Step> = Group<S> | S;

export const goesToFix = (step: Pick<Step, 'findings'>): boolean => step.findings === undefined || step.findings === 'fix';

export const isGroup = (node: Node): node is Group => 'kind' in node;

function flowSchemas<S>(step: z.ZodType<S, unknown>) {
  const sequential = z.strictObject({
    id,
    kind: z.literal('sequential'),
    get children(): z.ZodArray<typeof node> { return z.array(node); },
  });
  const parallel = z.strictObject({
    id,
    kind: z.literal('parallel'),
    join: z.literal('all_pass').default('all_pass'),
    get children(): z.ZodArray<typeof node> { return z.array(node); },
  });
  const node: z.ZodType<Node<S>, unknown> = z.xor([sequential, parallel, step]);
  return { sequential, parallel, group: z.xor([sequential, parallel]), node };
}
const { sequential: sequentialSchema, parallel: parallelSchema, group: groupSchema, node: nodeSchema } = flowSchemas(stepSchema);
const effectiveGroupSchema = flowSchemas(effectiveStepSchema).group;
// A step as a workspace writes it. workflow-own.ts fills in what it leaves out.
const writtenStepSchema = fileStepSchema.partial({ executor: true }).extend({ shell: text.optional() });
export type WrittenStep = z.output<typeof writtenStepSchema>;
const ownFlow = flowSchemas(writtenStepSchema);
// What the form of a full step says of a written one: its executor is missing, or shell is there.
export const unwrittenIssues = (step: Pick<WrittenStep, 'executor' | 'shell'>): z.core.$ZodIssue[] => [
  ...(step.executor === undefined ? [{ code: 'invalid_type' as const, expected: 'string' as const, path: ['executor'], input: undefined, message: '' }] : []),
  ...(step.shell === undefined ? [] : [{ code: 'unrecognized_keys' as const, keys: ['shell'], path: [], input: step, message: '' }]),
];

predicateSchema.register(definitions, { id: 'predicate' });
sequentialSchema.register(definitions, { id: 'sequential_group' });
parallelSchema.register(definitions, { id: 'parallel_group' });
nodeSchema.register(definitions, { id: 'node' });
ownFlow.sequential.register(definitions, { id: 'own_sequential_group' });
ownFlow.parallel.register(definitions, { id: 'own_parallel_group' });
ownFlow.node.register(definitions, { id: 'own_node' });

// Named caps use the claim's frozen limit when available, otherwise the factory setting.
// An edge cap counts all traversals of that edge. The setting separately limits stalled rounds.
// Command edges use neither the edge cap nor the iteration count.
export const CAP_SETTINGS = ['SF_MAX_ITERATIONS', 'SF_GATE_MAX_ROUNDS'] as const;
export type CapSetting = (typeof CAP_SETTINGS)[number];
const cap = z.xor([positiveInt, z.strictObject({ setting: z.enum(CAP_SETTINGS) })]);
export type Cap = z.output<typeof cap>;
const transition = z.strictObject({
  id,
  from: z.strictObject({ node: id, status }),
  to: id,
  when: predicateSchema.optional(),
  // Only command edges may use null for an uncapped edge.
  cap: cap.nullable().optional(),
});

const executor = z.strictObject({ kind: z.enum(EXECUTOR_KINDS), handler: id });
const action = z.strictObject({ executor: id, handler: id, settings: z.record(text, text).optional() });
const credentials = z.record(envName, z.strictObject({ env: envName })).optional();
// Opted-in E2E checks rerun failed specs at the frozen delivery target before routing the result.
export const E2E_BASELINES = ['frozen_target'] as const;
const command = z.xor([
  z.strictObject({ shell: text, credentials }),
  z.strictObject({ setting: z.literal(COMMAND_SETTINGS[0]), credentials }),
  z.strictObject({ setting: z.literal(COMMAND_SETTINGS[1]), credentials, baseline: z.enum(E2E_BASELINES).optional() }),
]);
export const DECISION_MODES = ['human', 'propose', 'arbiter'] as const;
// Arbitration is required for propose and arbiter and forbidden for human.
const decision = z.strictObject({
  category_handler: id,
  mode: z.enum(DECISION_MODES),
  rule_version: z.literal('v1'),
  actions: z.record(id, id).refine((value) => Object.keys(value).length > 0, 'At least one action is required.'),
  arbitration: z.strictObject({
    actions: ids.min(1).refine(distinct, 'Actions must be distinct.').register(definitions, { uniqueItems: true }),
    disputed_vendors: z.strictObject({ claude: id, codex: id }),
  }).optional(),
});
export type DecisionBinding = z.output<typeof decision>;
const bindings = z.strictObject({
  executors: z.record(id, executor).optional(),
  actions: z.record(id, action).optional(),
  commands: z.record(id, command).optional(),
  decisions: z.record(id, decision).optional(),
  hooks: z.record(hookId, hookBinding).optional(),
});

// The default gate budget allows SF_GATE_MAX_TOKENS for each started block of changed lines.
// Even a diff with no changed lines gets one block.
export const GATE_BUDGET_LINES = 2000;

// A claim records resolved_limits in LIMIT_POLICIES order. The gate budget uses one source.
// Precedence is workspace, shared, explicit environment setting, template, then factory default.
const limitPolicy = <S extends z.ZodType, C extends Partial<Config>>(policy: { validator: S; overlay?: S; setting: SourcedSetting; value: (config: C) => z.output<S> }) => policy;
export const LIMIT_POLICIES = {
  stalled_review_rounds: limitPolicy({ validator: positiveInt, setting: 'SF_MAX_ITERATIONS', value: (config: Pick<Config, 'maxIterations'>) => config.maxIterations }),
  stalled_gate_rounds: limitPolicy({ validator: positiveInt, setting: 'SF_GATE_MAX_ROUNDS', value: (config: Pick<Config, 'gateMaxRounds'>) => config.gateMaxRounds }),
  implementer_max_turns: limitPolicy({ validator: positiveInt, setting: 'SF_MAX_TURNS', value: (config: Pick<Config, 'maxTurns'>) => config.maxTurns }),
  implementer_turn_limit_continues: limitPolicy({ validator: z.int().min(0), overlay: z.int().min(0).max(10), setting: 'SF_TURN_LIMIT_CONTINUES', value: (config: Pick<Config, 'turnLimitContinues'>) => config.turnLimitContinues }),
  review_max_turns: limitPolicy({ validator: positiveInt, setting: 'SF_REVIEW_MAX_TURNS', value: (config: Pick<Config, 'reviewMaxTurns'>) => config.reviewMaxTurns }),
  gate_token_budget: limitPolicy({
    validator: z.strictObject({ tokens_per_block: positiveInt, changed_lines_per_block: positiveInt }), setting: 'SF_GATE_MAX_TOKENS',
    value: (config: Pick<Config, 'gateMaxTokens'>) => ({ tokens_per_block: config.gateMaxTokens, changed_lines_per_block: GATE_BUDGET_LINES }),
  }),
  // Zero disables watching for a command that stays open without a running process.
  tool_stall_minutes: limitPolicy({ validator: z.int().min(0).max(60), setting: 'SF_TOOL_STALL_MIN', value: (config: Pick<Config, 'toolStallMin'>) => config.toolStallMin ?? DEFAULT_TOOL_STALL_MIN }),
};
export type LimitName = keyof typeof LIMIT_POLICIES;
export const CAP_LIMITS = { SF_MAX_ITERATIONS: 'stalled_review_rounds', SF_GATE_MAX_ROUNDS: 'stalled_gate_rounds' } as const satisfies Record<CapSetting, LimitName>;
export type LimitValue<N extends LimitName> = z.output<(typeof LIMIT_POLICIES)[N]['validator']>;
export const LIMIT_NAMES = Object.keys(LIMIT_POLICIES) as readonly LimitName[];
export type LimitConfig = (typeof LIMIT_POLICIES)[LimitName]['value'] extends (config: infer C) => unknown ? C : never;

const RESOLUTION: { [N in LimitName]: { setting: SourcedSetting; value: (config: LimitConfig) => LimitValue<N> } } = LIMIT_POLICIES;
export const limitSetting = (name: LimitName): SourcedSetting => RESOLUTION[name].setting;
export const factoryLimit = <N extends LimitName>(name: N, config: LimitConfig): LimitValue<N> => RESOLUTION[name].value(config);
export const declaredLimit = <N extends LimitName>(name: N, declared: { readonly [K in LimitName]?: LimitValue<K> | undefined }): LimitValue<N> | undefined => declared[name];

// A workflow file and a saved snapshot may hold these two beside the limits. They have no effect: the
// merge drops them, and no claim freezes them.
const quickFixSize = z.int().min(1).max(100_000);
const INERT_LIMITS = { quick_fix_max_lines: quickFixSize, quick_fix_max_files: quickFixSize };
type InertLimitName = keyof typeof INERT_LIMITS;
export const INERT_LIMIT_NAMES = Object.keys(INERT_LIMITS) as readonly InertLimitName[];
export const isInertLimit = (name: string): name is InertLimitName => Object.hasOwn(INERT_LIMITS, name);
// Every name that a file or a snapshot may hold, in the order of the generated schema and of
// resolved_limits.
export type SavedLimitName = LimitName | InertLimitName;
export const SAVED_LIMIT_NAMES: readonly SavedLimitName[] = LIMIT_NAMES.flatMap((name) => (name === 'tool_stall_minutes' ? [...INERT_LIMIT_NAMES, name] : [name]));

const limitFields = (file: 'template' | 'overlay') => Object.fromEntries(SAVED_LIMIT_NAMES.map((name) => {
  if (isInertLimit(name)) {
    return [name, INERT_LIMITS[name].optional()];
  }
  const { validator, overlay = validator } = LIMIT_POLICIES[name];
  return [name, (file === 'overlay' ? overlay : validator).optional()];
})) as { [N in LimitName]: z.ZodOptional<(typeof LIMIT_POLICIES)[N]['validator']> } & { [N in InertLimitName]: z.ZodOptional<typeof quickFixSize> };

// Technical retries are per job phase. Zero disables them.
// Omission leaves the default to technicalRetries instead of freezing a value.
// Workflow files can set technical retries. There is no environment setting for them.
const MAX_TECHNICAL_RETRIES = 3;
const DEFAULT_TECHNICAL_RETRIES = 1;
const technicalFailureRetries = z.int().min(0).max(MAX_TECHNICAL_RETRIES).register(definitions, { default: DEFAULT_TECHNICAL_RETRIES }).optional();
export const technicalRetries = (declared: { readonly technical_failure_retries?: number | undefined }): number => declared.technical_failure_retries ?? DEFAULT_TECHNICAL_RETRIES;

// Null disables an absolute cap. Iterations count accepted backward and self traversals.
// The cost cap uses Claude USD. Codex counts input and output tokens.
// ADR 0006, Budget fuse. Only opted-in claims freeze available thresholds per story point.
// Either provider can trigger the run's one warning at 2×.
// Claude stops dispatching at 3× or a lower absolute cap.
// New Codex calibration only warns. Honor a Codex stop threshold already frozen in a snapshot.
const limits = z.strictObject({
  iterations: positiveInt.nullable(),
  cost_usd: z.number().positive().nullable(),
  codex_tokens: positiveInt.nullable(),
  calibrated_budget: z.boolean().default(false),
  ...limitFields('template'),
  technical_failure_retries: technicalFailureRetries,
});
export type Limits = z.output<typeof limits>;

// ADR 0006, Planning amendment. The job runner never executes planning or landing stages.
// Snapshots omit planning and landing. A loop's cap names a setting the reader resolves.
const plannedSetting = z.strictObject({ name: text, readers: z.array(text).min(1) });
const stageSchema = z.strictObject({
  id,
  label: text,
  executors: z.array(executor).min(1),
  within: id.optional(),
  optional: z.boolean().optional(),
  when: text,
  does: text,
  facts: z.array(z.strictObject({ label: text, value: text })).optional(),
  settings: z.array(plannedSetting).optional(),
  records: z.array(z.strictObject({ name: text, writers: z.array(text).min(1) })).optional(),
  loop: z.strictObject({ to: id, cap: text }).optional(),
});
export type PlanningStage = z.output<typeof stageSchema>;

function stageProblems(stages: readonly PlanningStage[]): Array<{ path: (string | number)[]; message: string }> {
  const problems: Array<{ path: (string | number)[]; message: string }> = [];
  const seen = new Map<string, PlanningStage>();
  let top: PlanningStage | undefined;
  stages.forEach((stage, index) => {
    const at = (...field: string[]): (string | number)[] => ['stages', index, ...field];
    if (seen.has(stage.id)) {
      problems.push({ path: at('id'), message: 'Stage IDs must be distinct.' });
    }
    if (stage.within === undefined) {
      top = stage;
    } else if (top === undefined || stage.within !== top.id) {
      problems.push({ path: at('within'), message: 'A stage runs within the last top-level stage before it.' });
    }
    if (stage.loop !== undefined) {
      if (!seen.has(stage.loop.to)) {
        problems.push({ path: at('loop', 'to'), message: 'A loop goes back to an earlier stage.' });
      }
      if (!(stage.settings ?? []).some((setting) => setting.name === stage.loop!.cap)) {
        problems.push({ path: at('loop', 'cap'), message: 'A loop\'s cap names one of the stage\'s settings.' });
      }
    }
    if (!seen.has(stage.id)) {
      seen.set(stage.id, stage);
    }
  });
  return problems;
}

const planningOf = <S extends z.ZodType<PlanningStage>>(stage: S) => z.strictObject({ note: text, stages: z.array(stage).min(1) }).superRefine((value, context) => {
  for (const problem of stageProblems(value.stages)) {
    context.addIssue({ code: 'custom', ...problem });
  }
});

// Workspace automatic checks default to enabled. With no executor choice, Claude leads.
// SF_TASK_CHECK_CODEX=auto adds Codex based on the Task's planner and write history.
// An explicit executor choice bypasses that test.
// Omitted model, effort and max_turns use their settings. Empty skills clear the inherited list.
export const TASK_CHECK_STAGE = 'task_check';
export const TASK_CHECK_EXECUTORS = ['claude', 'codex', 'both'] as const;
export type TaskCheckExecutor = (typeof TASK_CHECK_EXECUTORS)[number];
const MAX_CHECK_TURNS = 100_000;
const checkerModel = z.string().regex(MODEL_PATTERN).optional();
const taskCheckPolicyFields = {
  enabled: z.boolean().optional(),
  executor: z.enum(TASK_CHECK_EXECUTORS).optional(),
  claude: z.strictObject({ model: checkerModel, effort: z.enum(CLAUDE_EFFORTS).optional(), max_turns: z.int().min(1).max(MAX_CHECK_TURNS).optional(), skills: skills.optional() }).optional(),
  codex: z.strictObject({ model: checkerModel, effort: z.enum(CODEX_EFFORTS).optional(), skills: skills.optional() }).optional(),
};
export const TASK_CHECK_POLICY_FIELDS = Object.keys(taskCheckPolicyFields) as ReadonlyArray<keyof typeof taskCheckPolicyFields>;
const taskCheckPolicySchema = z.strictObject(taskCheckPolicyFields);
export type TaskCheckPolicyInput = z.output<typeof taskCheckPolicySchema>;

// When enabled is omitted, the presence of plan_revision in workspaces.json decides.
// Rounds default to that entry's rounds. Only workspaces.json sets force_majors.
// Model and effort default to Codex settings. An empty skills list clears inherited skills.
// targeted, off by default, asks for edits tied to findings in place of the whole Task.
export const PLAN_REVISION_STAGE = 'plan_revision';
export const PLAN_REVISION_EXECUTORS = ['codex'] as const;
const planRevisionPolicyFields = {
  enabled: z.boolean().optional(),
  executor: z.enum(PLAN_REVISION_EXECUTORS).optional(),
  model: z.string().regex(MODEL_PATTERN).optional(),
  effort: z.enum(CODEX_EFFORTS).optional(),
  rounds: z.int().min(1).max(MAX_REVISION_ROUNDS).optional(),
  targeted: z.boolean().optional(),
  skills: skills.optional(),
};
export const PLAN_REVISION_POLICY_FIELDS = Object.keys(planRevisionPolicyFields) as ReadonlyArray<keyof typeof planRevisionPolicyFields>;
const planRevisionPolicySchema = z.strictObject(planRevisionPolicyFields);
export type PlanRevisionPatch = z.output<typeof planRevisionPolicySchema>;

// Required mode needs approval of the exact saved Task revision before a new claim.
// The factory workspace requires advisory mode. See ADR 0006, Planning amendment.
export const APPROVAL_STAGE = 'approval';
export const APPROVAL_MODES = ['advisory', 'required'] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];
export const DEFAULT_APPROVAL_MODE: ApprovalMode = 'advisory';
const approvalPolicyFields = { mode: z.enum(APPROVAL_MODES).optional() };
export const APPROVAL_POLICY_FIELDS = Object.keys(approvalPolicyFields) as ReadonlyArray<keyof typeof approvalPolicyFields>;
const approvalPolicySchema = z.strictObject(approvalPolicyFields);

// In Jira mode, New ticket saves a local Task from the issue. Refresh rereads the issue.
export const REQUEST_STAGE = 'request';
export const PLANNING_SOURCES = ['planner', 'jira'] as const;
export type PlanningSource = (typeof PLANNING_SOURCES)[number];
export const DEFAULT_PLANNING_SOURCE: PlanningSource = 'planner';
const requestPolicyFields = { planning_source: z.enum(PLANNING_SOURCES).optional() };
export const REQUEST_POLICY_FIELDS = Object.keys(requestPolicyFields) as ReadonlyArray<keyof typeof requestPolicyFields>;
const requestPolicySchema = z.strictObject(requestPolicyFields);

// The planning copy uses the workspace's effective list. ChatGPT uses the shared settings and
// falls back to SF_PLAN_SKILL, then to the template. An empty list clears inherited skills.
export const PLANNER_SESSION_STAGE = 'planner_session';
const plannerSessionPolicyFields = { skills: skills.optional() };
export const PLANNER_SESSION_POLICY_FIELDS = Object.keys(plannerSessionPolicyFields) as ReadonlyArray<keyof typeof plannerSessionPolicyFields>;
const plannerSessionPolicySchema = z.strictObject(plannerSessionPolicyFields);

const STAGE_POLICY_FIELDS: Readonly<Record<string, readonly string[]>> = {
  [TASK_CHECK_STAGE]: TASK_CHECK_POLICY_FIELDS, [PLAN_REVISION_STAGE]: PLAN_REVISION_POLICY_FIELDS, [APPROVAL_STAGE]: APPROVAL_POLICY_FIELDS, [REQUEST_STAGE]: REQUEST_POLICY_FIELDS,
  [PLANNER_SESSION_STAGE]: PLANNER_SESSION_POLICY_FIELDS,
};
const ALL_POLICY_FIELDS = [...new Set(Object.values(STAGE_POLICY_FIELDS).flat())];

function unknownPolicyFields(value: PlanningStage, context: z.RefinementCtx): void {
  const allowed = Object.hasOwn(STAGE_POLICY_FIELDS, value.id) ? STAGE_POLICY_FIELDS[value.id]! : [];
  for (const field of ALL_POLICY_FIELDS.filter((name) => !allowed.includes(name) && Object.hasOwn(value, name))) {
    context.addIssue({ code: 'custom', path: [field], message: 'Unknown field.' });
  }
}

const checkerSkills = z.strictObject({ skills: skills.optional() }).optional();
const templateStageSchema = stageSchema.extend({ skills: skills.optional(), claude: checkerSkills, codex: checkerSkills }).superRefine(unknownPolicyFields);

const effectiveStageSchema = stageSchema.extend({
  ...taskCheckPolicyFields, model: planRevisionPolicyFields.model, effort: planRevisionPolicyFields.effort, rounds: planRevisionPolicyFields.rounds, targeted: planRevisionPolicyFields.targeted, mode: approvalPolicyFields.mode,
  planning_source: requestPolicyFields.planning_source, skills: plannerSessionPolicyFields.skills,
})
  .superRefine((value, context) => {
    unknownPolicyFields(value, context);
    if (value.id === PLAN_REVISION_STAGE && value.executor !== undefined && !(PLAN_REVISION_EXECUTORS as readonly string[]).includes(value.executor)) {
      context.addIssue({ code: 'custom', path: ['executor'], message: `Expected ${PLAN_REVISION_EXECUTORS.map((name) => JSON.stringify(name)).join(' or ')}.` });
    }
  });
export type EffectivePlanningStage = z.output<typeof effectiveStageSchema>;

// Start and the plan check cap rule file content in bytes. Omission inherits SF_RULES_MAX_BYTES.
const MAX_RULES_BYTES = 16 * 1024 * 1024;
const rulesBytes = z.int().min(1).max(MAX_RULES_BYTES).optional();
// Plan check inserts from the shared file come before those from the workspace file.
const effectivePlanningSchema = planningOf(effectiveStageSchema).safeExtend({ rules_max_bytes: rulesBytes, steps: z.array(stepSchema).optional() });
export type Planning = z.output<typeof effectivePlanningSchema>;

export const TEMPLATE_ONLY_FIELDS: readonly string[] = ['planning.note', 'planning.stages', 'landing'];

// Landing stages are declarations. Workspace messages appear in insert_after order.
const landingSchema = planningOf(stageSchema);
const effectiveLandingSchema = landingSchema.safeExtend({ steps: z.array(stepSchema).optional() });

// Tells a person what the workflow is for. No job runs it, so the snapshot leaves it out.
export const MAX_DESCRIPTION_CHARS = 160;
const description = z.string().max(MAX_DESCRIPTION_CHARS).refine((value) => value.trim() !== '' && !/[\r\n]/.test(value), 'Write one line of text.');

export const templateSchema = z.strictObject({
  schema_version: z.literal(1),
  id,
  description: description.optional(),
  facts: ids.refine(distinct, 'Facts must be distinct.').register(definitions, { uniqueItems: true }).optional(),
  bindings,
  limits,
  planning: planningOf(templateStageSchema).optional(),
  flow: groupSchema,
  landing: landingSchema.optional(),
  transitions: z.array(transition).optional(),
});

const patch = z.strictObject({
  ...(Object.fromEntries(PATCH_FIELDS.map((field) => [field, stepFields[field].optional()])) as { [K in (typeof PATCH_FIELDS)[number]]: z.ZodOptional<(typeof stepFields)[K]> }),
  preview: previewSchema.optional(),
});

// Unset review fields use factory settings. An empty path list clears inherited paths.
// With the gate on, the Task's review choice takes precedence over claude_review.
const reviews = z.strictObject({
  claude_review: z.enum(['ticket', 'always']).optional(),
  gate_level: z.enum(['auto', 'full']).optional(),
  gate_full_paths: z.array(text).optional(),
  sensitive_paths: z.array(text).optional(),
});

// The shared file extends a template. A workspace overlay can extend a template or the shared file.
export const overlaySchema = z.strictObject({
  schema_version: z.literal(1),
  extends: id,
  bindings: bindings.optional(),
  planning: z.strictObject({
    rules_max_bytes: rulesBytes,
    task_check: taskCheckPolicySchema.optional(), plan_revision: planRevisionPolicySchema.optional(), approval: approvalPolicySchema.optional(), request: requestPolicySchema.optional(),
    planner_session: plannerSessionPolicySchema.optional(),
  }).optional(),
  steps: z.record(id, patch).optional(),
  // Reads the Task and the code, runs a command or asks a person before the first change. before is
  // always implement.
  insert_before: z.array(z.strictObject({ before: id, step: writtenStepSchema })).optional(),
  insert_after: z.array(z.strictObject({ after: id, step: writtenStepSchema }).superRefine((entry: { after?: unknown; step?: Partial<WrittenStep> } | null, context) => {
    const { after, step } = entry ?? {}; // This check also gets an entry that is empty in the file.
    // Only what stands right after Implement may leave out as much as a step before it. A command or a
    // question elsewhere is told its place by the merge, which knows the workflow.
    const partly = typeof step !== 'object' || step === null || after === 'implement' || step.action === 'run' || step.action === 'ask';
    for (const issue of partly ? [] : unwrittenIssues(step)) {
      context.addIssue({ ...issue, path: ['step', ...issue.path] });
    }
  // Also beside other faults of the entry, so that one check names them all.
  }, { when: () => true })).optional(),
  reviews: reviews.optional(),
  limits: z.strictObject({ calibrated_budget: z.boolean().optional(), ...limitFields('overlay'), technical_failure_retries: technicalFailureRetries })
    // Report empty limits at calibrated_budget only if field validation passed.
    .refine((value) => Object.keys(value).length > 0, { path: ['calibrated_budget'], error: 'Required field is missing.', when: ({ issues }) => issues.length === 0 }).register(definitions, { minProperties: 1 }).optional(),
});

// A workspace's own file that holds only differences: from a template, from the shared settings with
// extends: shared, or from the workspace's default with extends: default. It has the form and the
// bounds of a settings file, whose schema above publishes it too.
export const ownDifferencesSchema = overlaySchema.omit({ planning: true });

// A workspace's own workflow that is a complete definition. workflow-own.ts fills in what the file
// leaves out.
export const ownWorkflowSchema = templateSchema.omit({ planning: true, landing: true }).extend({
  bindings: bindings.optional(),
  limits: limits.partial({ iterations: true, cost_usd: true, codex_tokens: true }).optional(),
  flow: ownFlow.group,
});
export type OwnWorkflow = z.output<typeof ownWorkflowSchema>;

const effectiveOf = (flow: typeof effectiveGroupSchema) => templateSchema.extend({ planning: effectivePlanningSchema.optional(), flow, landing: effectiveLandingSchema.optional(), reviews: reviews.optional() }).superRefine((value, context) => {
  for (const problem of previewProblems(value)) {
    context.addIssue({ code: 'custom', ...problem });
  }
});
export const effectiveWorkflowSchema = effectiveOf(effectiveGroupSchema);
// Snapshots without skill pins can contain repeated skill IDs in job steps.
// Their graph check skips restrictions on executors and parallel steps that take skills.
export const legacyEffectiveWorkflowSchema = effectiveOf(flowSchemas(effectiveStepSchema.extend({ skills: ids.optional() })).group);

export function isBuiltinHandover(bindings: Template['bindings'], step: Pick<Step, 'executor' | 'action'>): boolean {
  const executor = Object.hasOwn(bindings.executors ?? {}, step.executor) ? bindings.executors![step.executor] : undefined;
  const action = Object.hasOwn(bindings.actions ?? {}, step.action) ? bindings.actions![step.action] : undefined;
  return executor?.kind === 'builtin' && action?.handler === PREVIEW_HANDLER;
}

// The text of a listed command that needs no credentials. Undefined for every other command.
export function plainShell(bindings: Template['bindings'], name: string): string | undefined {
  const command = Object.hasOwn(bindings.commands ?? {}, name) ? bindings.commands![name] : undefined;
  if (command === undefined || !('shell' in command) || Object.keys(command.credentials ?? {}).length > 0) {
    return undefined;
  }
  return command.shell;
}

// Only workspace settings can add previews. Check the original template step and bindings so an
// overlay cannot turn another step into the builtin handover. The merge reports unknown step IDs.
export function previewTargets(template: Pick<Template, 'bindings' | 'flow'>, patches: Readonly<Record<string, { preview?: unknown }>>): string[] {
  const steps = new Map<string, Step>();
  const visit = (node: Node): void => {
    if (isGroup(node)) {
      node.children.forEach(visit);
    } else if (!steps.has(node.id)) {
      steps.set(node.id, node);
    }
  };
  visit(template.flow);
  return Object.entries(patches).filter(([id, patch]) => patch.preview !== undefined && steps.has(id) && !isBuiltinHandover(template.bindings, steps.get(id)!)).map(([id]) => id);
}

function previewProblems(workflow: Pick<Template, 'bindings' | 'flow'>): Array<{ path: (string | number)[]; message: string }> {
  const problems: Array<{ path: (string | number)[]; message: string }> = [];
  const visit = (node: Node, path: (string | number)[]): void => {
    if (isGroup(node)) {
      node.children.forEach((child, index) => visit(child, [...path, 'children', index]));
      return;
    }
    if (node.preview === undefined) {
      return;
    }
    if (!isBuiltinHandover(workflow.bindings, node)) {
      problems.push({ path: [...path, 'preview'], message: PREVIEW_TARGET_ONLY });
    }
    if (plainShell(workflow.bindings, node.preview.command) === undefined) {
      problems.push({ path: [...path, 'preview', 'command'], message: 'The preview\'s command must be a shell command binding without credentials.' });
    }
  };
  visit(workflow.flow, ['flow']);
  return problems;
}

// A whole workflow of a workspace also has the form of a template, so more than one form can fit.
const workflowFileSchema = z.union([templateSchema, overlaySchema, ownWorkflowSchema]);

export type Template = z.output<typeof effectiveWorkflowSchema>;

export function approvalMode(workflow: Template): ApprovalMode {
  return workflow.planning?.stages.find((stage) => stage.id === APPROVAL_STAGE)?.mode ?? DEFAULT_APPROVAL_MODE;
}

export function planningSource(workflow: Template): PlanningSource {
  return workflow.planning?.stages.find((stage) => stage.id === REQUEST_STAGE)?.planning_source ?? DEFAULT_PLANNING_SOURCE;
}

export function workflowJsonSchema(): Record<string, unknown> {
  const { $schema, ...rest } = z.toJSONSchema(workflowFileSchema, { target: 'draft-2020-12', io: 'input', metadata: definitions });
  return { $schema, $id: SCHEMA_ID, ...rest };
}
