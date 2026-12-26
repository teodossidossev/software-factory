// The runtime schema of a workflow file, version 1, and the JSON Schema generated from it
// (workflows/workflow-v1.schema.json, written by npm run workflow-schema). A file is either a
// template (factory/workflows/<id>.yaml: the whole flow) or an overlay (a workspace's
// workflows/<workspace>.yaml in the settings folder: extends one template and changes only what
// differs, by step ID). The schema checks the shape alone; references between parts, executor
// compatibility, the effort ladder and the flow's graph are src/workflow-graph.ts's.
import { z } from 'zod';
import { type CodexEffort, type Config, DEFAULT_QUICK_FIX_MAX_FILES, DEFAULT_QUICK_FIX_MAX_LINES, DEFAULT_TOOL_STALL_MIN, type ReviewEffort, type SourcedSetting } from './config.js';
import { MAX_REVISION_ROUNDS } from './registry.js';

const SCHEMA_ID = 'urn:software-factory:workflow:v1';
export const ID_PATTERN = /^[a-z][a-z0-9_-]*$/;
// A literal model ID, passed to its executor as is; it may end in one suffix in square brackets
// (claude-opus-5-6[1m]). A step's literal model wins over its action's
// bound setting (model: SF_MODEL, a setting's name); a step's null leaves the model to that setting,
// and the setting unset to the executor's own default.
export const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*(?:\[[A-Za-z0-9._-]+\])?$/;

// The effort ladder of the Codex and Claude handlers, ascending (config.ts's SF_CODEX_EFFORT and
// SF_REVIEW_EFFORT values): Claude has max above xhigh.
export const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const satisfies readonly CodexEffort[];
export const CLAUDE_EFFORTS = [...CODEX_EFFORTS, 'max'] as const satisfies readonly ReviewEffort[];

const EXECUTOR_KINDS = ['agent', 'command', 'builtin', 'human'] as const;
const STATUSES = ['pass', 'findings', 'fail', 'needs_human'] as const;
export const FLOORS = ['tests', 'e2e', 'review', 'evidence'] as const;
const COMMAND_SETTINGS = ['test_command', 'e2e_command'] as const;
// The fields an overlay may set on a template step, each replaced whole (skills too: an empty list
// clears the template's; hooks too: the step's whole hook lists).
export const PATCH_FIELDS = ['executor', 'action', 'model', 'effort', 'timeout_ms', 'skills', 'principles', 'budget', 'when', 'session', 'escalate', 'enabled', 'command', 'lock', 'ports', 'hooks', 'findings',
  'title', 'template',
] as const;

// A hook's ID, a reference to one and its script's name: lowercase ASCII letters, digits and
// hyphens, a letter or digit first, at most 64 characters (src/execution/workflow-hooks.ts opens
// hooks/<script>.sh in the settings folder). The pattern carries no flag (the JSON Schema keeps its source).
export const HOOK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
// The longest a hook may run, in milliseconds.
export const MAX_HOOK_TIMEOUT_MS = 60_000;

const id = z.string().regex(ID_PATTERN);
const ids = z.array(id);
const status = z.enum(STATUSES);
const positiveInt = z.int().positive();
const text = z.string().min(1);
// An environment variable's name, as config.ts reads them from the environment file.
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

// Whether a list holds no value twice.
const distinct = (values: readonly unknown[]): boolean => new Set(values).size === values.length;

// The JSON Schema's metadata, the only registry workflowJsonSchema reads: an id names a shared
// definition ($defs, the recursive parts); uniqueItems marks a list that refuses repeats and
// minProperties an object that refuses to be empty; default names what an absent value means; type
// names the type of a value that src/workflow-places.ts checks alone (messageText).
const definitions = z.registry<{ id?: string; uniqueItems?: true; minProperties?: 1; default?: number; type?: 'string' }>();

// A result's blocking severities, worst first: a findings result with neither counts as a pass.
export const BLOCKING_SEVERITIES = ['blocker', 'major'] as const;
export type BlockingSeverity = (typeof BLOCKING_SEVERITIES)[number];

// A result predicate's blocking_severity matches the named result's highest blocking severity.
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
// The action handler of a workspace's own step: after Implement (src/execution/own-step.ts), or with the
// plan check (src/plan-steps.ts).
export const OWN_STEP_HANDLER = 'skill';
// The steps whose launches use skills, by their action handlers: the Implementer's turns, the two
// reviewers, the simplification pass and the last review, whose steps have these IDs in the classic
// template too, then a workspace's own step.
export const SKILL_STEPS = ['implement', 'fix', 'mr_text', 'claude_review', 'codex_gate', 'simplify', 'last_review', OWN_STEP_HANDLER] as const;
// Where the change comments of a workspace's own step lead: a Fix before the reviews (what an absent
// field means too), or nowhere, as comments on the job's page. Those of a step with the plan check lead
// to the check's own findings, or nowhere, as comments on the ticket's page.
export const OWN_STEP_FINDINGS = ['fix', 'comments'] as const;

// The action handler of a workspace's message after the merge (src/landing-messages.ts), and the stage
// of landing that it stands after.
export const MESSAGE_HANDLER = 'message';
export const MERGE_STAGE = 'merge';
// A message's to and text, of any type here: src/workflow-places.ts's messageProblems refuses a value
// that is no text in the words of its field.
const messageText = z.unknown().register(definitions, { type: 'string' }).optional();

// A list of skills, a step's or a planning agent's: the names of installed skills, each once. Absent,
// the step has none, but for last_review, which then follows the workspace's last_review_skill; empty,
// none (src/skills.ts), and no last review.
const skills = ids.refine(distinct, 'Skills must be distinct.').register(definitions, { uniqueItems: true });

// The managed preview of the handed-over checkout (src/managed-preview.ts), set only by a workspace
// overlay's patch of the template's builtin handover step (steps.<id>.preview): the shell command
// binding it runs (bindings.commands, a shell one without credentials), the loopback port it listens
// on, the path whose direct 2xx answer makes it ready and how long it may take to start. The path
// starts with exactly one slash and holds no backslash, whitespace, control character, query or
// fragment. The pattern carries no flag and names the control characters (Cc: U+0000–U+001F,
// U+007F–U+009F) by range, because the generated JSON Schema keeps only its source: a consumer
// compiling it without flags must accept and refuse the same paths as the runtime.
const PREVIEW_PORTS = { min: 1024, max: 65_535 } as const;
const PREVIEW_TIMEOUTS_MS = { min: 1000, max: 120_000 } as const;
const DEFAULT_PREVIEW_READINESS_PATH = '/';
const DEFAULT_PREVIEW_TIMEOUT_MS = 30_000;
const READINESS_PATH_PATTERN = /^\/(?!\/)[^\s\\?#\x00-\x1f\x7f-\x9f]*$/;
const previewSchema = z.strictObject({
  command: id,
  port: z.int().min(PREVIEW_PORTS.min).max(PREVIEW_PORTS.max),
  readiness_path: z.string().regex(READINESS_PATH_PATTERN).default(DEFAULT_PREVIEW_READINESS_PATH),
  timeout_ms: z.int().min(PREVIEW_TIMEOUTS_MS.min).max(PREVIEW_TIMEOUTS_MS.max).default(DEFAULT_PREVIEW_TIMEOUT_MS),
});
export type PreviewPolicy = z.output<typeof previewSchema>;
// The handler of the step a preview belongs to: the builtin hand-over.
export const PREVIEW_HANDLER = 'handover';
export const PREVIEW_TARGET_ONLY = 'Only the template\'s builtin handover step takes a preview.';

// A step's hooks: the registered hooks (bindings.hooks) run before its attempt, at its confirmed
// startup (during.started) and after its completion, each list in its order, each hook once in it.
const hookId = z.string().regex(HOOK_ID_PATTERN);
const hookList = z.array(hookId).refine(distinct, 'Hooks must be distinct.').register(definitions, { uniqueItems: true });
const stepHooks = z.strictObject({ before: hookList.optional(), during: z.strictObject({ started: hookList.optional() }).optional(), after: hookList.optional() });
export type StepHooks = z.output<typeof stepHooks>;
// A registered hook: its script's name, the lowercase SHA-256 of the script's bytes and its limit.
const hookBinding = z.strictObject({ script: hookId, sha256: z.string().regex(/^[0-9a-f]{64}$/), timeout_ms: z.int().min(1).max(MAX_HOOK_TIMEOUT_MS) });
export type HookBinding = z.output<typeof hookBinding>;

// The fields both a template step and an overlay's patch may hold, with their types.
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
  // The form of the merge request (src/mr-form.ts), of the step with the handler mr_text alone; what each
  // may hold is mrFormProblems's to check, there.
  title: z.string(),
  template: z.string(),
};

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
  // Of a message after the merge alone: the name of its address in the settings files, and its text.
  to: messageText,
  text: messageText,
});

// An effective step: a template's, with the preview an overlay may merge onto the builtin handover.
const effectiveStepSchema = stepSchema.extend({ preview: previewSchema.optional() });

export type Step = z.output<typeof effectiveStepSchema>;
export type Status =(typeof STATUSES)[number];
export type Group = { id: string; kind: 'sequential'; children: Node[] } | { id: string; kind: 'parallel'; join: 'all_pass'; children: Node[] };
export type Node = Group | Step;

// Whether what a workspace's own step finds is to be fixed (OWN_STEP_FINDINGS).
export const goesToFix = (step: Pick<Step, 'findings'>): boolean => step.findings !== 'comments';

// A group has a kind; a step has none.
export const isGroup = (node: Node): node is Group => 'kind' in node;

// The flow's schemas over a step's: the template's (no preview) and the effective workflow's.
function flowSchemas(step: z.ZodType<Step, unknown>) {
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
  const node: z.ZodType<Node, unknown> = z.xor([sequential, parallel, step]);
  return { sequential, parallel, group: z.xor([sequential, parallel]), node };
}
const { sequential: sequentialSchema, parallel: parallelSchema, group: groupSchema, node: nodeSchema } = flowSchemas(stepSchema);
const effectiveGroupSchema = flowSchemas(effectiveStepSchema).group;

predicateSchema.register(definitions, { id: 'predicate' });
sequentialSchema.register(definitions, { id: 'sequential_group' });
parallelSchema.register(definitions, { id: 'parallel_group' });
nodeSchema.register(definitions, { id: 'node' });

// The settings an edge's cap may name; the caller resolves each to a positive integer: the limit of
// CAP_LIMITS when the job's claim froze it, else the setting (src/execution/workflow-dispatch-recovery.ts's
// edgeCapSettings). A cap counts the edge's own traversals, whether their rounds made progress or not;
// the limit of the same number counts the rounds without progress alone. A command edge
// (src/workflow-graph.ts's isCommandTransition) takes cap: null, as the user's command is neither
// capped nor counted (src/workflow-evaluator.ts); every other edge refuses null.
export const CAP_SETTINGS = ['SF_MAX_ITERATIONS', 'SF_GATE_MAX_ROUNDS'] as const;
export type CapSetting = (typeof CAP_SETTINGS)[number];
const cap = z.xor([positiveInt, z.strictObject({ setting: z.enum(CAP_SETTINGS) })]);
export type Cap = z.output<typeof cap>;
const transition = z.strictObject({
  id,
  from: z.strictObject({ node: id, status }),
  to: id,
  when: predicateSchema.optional(),
  // null: uncapped, which only a command edge may be (src/workflow-graph.ts).
  cap: cap.nullable().optional(),
});

const executor = z.strictObject({ kind: z.enum(EXECUTOR_KINDS), handler: id });
const action = z.strictObject({ executor: id, handler: id, settings: z.record(text, text).optional() });
const credentials = z.record(envName, z.strictObject({ env: envName })).optional();
// The E2E comparison a command binding of the registry's e2e_command opts into: frozen_target reruns
// the specs that failed on the job's worktree at the job's frozen delivery target before a Fix
// (src/execution/e2e-baseline.ts); src/workflow-graph.ts checks that only an e2e command step uses it.
export const E2E_BASELINES = ['frozen_target'] as const;
const command = z.xor([
  z.strictObject({ shell: text, credentials }),
  z.strictObject({ setting: z.literal(COMMAND_SETTINGS[0]), credentials }),
  z.strictObject({ setting: z.literal(COMMAND_SETTINGS[1]), credentials, baseline: z.enum(E2E_BASELINES).optional() }),
]);
// A decision category's binding (src/workflow-decision-policy.ts checks the references): its
// registered category handler, its mode, the rule version, its actions (a local action ID to a
// handler the category registers) and, outside the human mode, the arbitration: the local actions an
// arbiter may take and, by the disputed vendor, the action binding whose agent arbitrates.
export const DECISION_MODES = ['human', 'propose', 'arbiter'] as const;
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

// The changed lines one SF_GATE_MAX_TOKENS covers: the block of a gate budget that no file sets.
export const GATE_BUDGET_LINES = 2000;

// The changed lines, or the files, a quick fix may have: the bounds of their settings.
const quickFixSize = z.int().min(1).max(100_000);

// The limits a workflow claim resolves and freezes (src/workflow-snapshot.ts's resolveLimits), one
// entry each: its validator in a template, the one in an overlay where that is narrower, the setting
// whose explicit value wins over the template's, and the factory's value of it, from the part of
// Config its parameter names (LimitConfig is all of them). An overlay and the shared settings file may
// set each; the gate's budget is one value, both its numbers from one source. The entries' order is
// the order of the snapshot's resolved_limits and of the template's limits. A Config written by hand
// without the quick fix's sizes or the minutes of a hung command counts as their settings' defaults.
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
  quick_fix_max_lines: limitPolicy({ validator: quickFixSize, setting: 'SF_QUICK_FIX_MAX_LINES', value: (config: Partial<Pick<Config, 'quickFixMaxLines'>>) => config.quickFixMaxLines ?? DEFAULT_QUICK_FIX_MAX_LINES }),
  quick_fix_max_files: limitPolicy({ validator: quickFixSize, setting: 'SF_QUICK_FIX_MAX_FILES', value: (config: Partial<Pick<Config, 'quickFixMaxFiles'>>) => config.quickFixMaxFiles ?? DEFAULT_QUICK_FIX_MAX_FILES }),
  tool_stall_minutes: limitPolicy({ validator: z.int().min(0).max(60), setting: 'SF_TOOL_STALL_MIN', value: (config: Pick<Config, 'toolStallMin'>) => config.toolStallMin ?? DEFAULT_TOOL_STALL_MIN }),
};
export type LimitName = keyof typeof LIMIT_POLICIES;
// The limit an edge's cap takes in the place of the setting it names, when the job's claim froze it.
export const CAP_LIMITS = { SF_MAX_ITERATIONS: 'stalled_review_rounds', SF_GATE_MAX_ROUNDS: 'stalled_gate_rounds' } as const satisfies Record<CapSetting, LimitName>;
export type LimitValue<N extends LimitName> = z.output<(typeof LIMIT_POLICIES)[N]['validator']>;
export const LIMIT_NAMES = Object.keys(LIMIT_POLICIES) as readonly LimitName[];
// The parameters of all the policies' values in one type.
export type LimitConfig = (typeof LIMIT_POLICIES)[LimitName]['value'] extends (config: infer C) => unknown ? C : never;

// A policy's setting and its factory value, and a workflow's own value of it, each typed by the field:
// one read for every policy, whatever its value's shape.
const RESOLUTION: { [N in LimitName]: { setting: SourcedSetting; value: (config: LimitConfig) => LimitValue<N> } } = LIMIT_POLICIES;
export const limitSetting = (name: LimitName): SourcedSetting => RESOLUTION[name].setting;
export const factoryLimit = <N extends LimitName>(name: N, config: LimitConfig): LimitValue<N> => RESOLUTION[name].value(config);
export const declaredLimit = <N extends LimitName>(name: N, declared: { readonly [K in LimitName]?: LimitValue<K> | undefined }): LimitValue<N> | undefined => declared[name];

// The policies' fields, each optional, as a template or an overlay checks them.
const limitFields = (file: 'template' | 'overlay') => Object.fromEntries(LIMIT_NAMES.map((name) => {
  const { validator, overlay = validator } = LIMIT_POLICIES[name];
  return [name, (file === 'overlay' ? overlay : validator).optional()];
})) as { [N in LimitName]: z.ZodOptional<(typeof LIMIT_POLICIES)[N]['validator']> };

// How often the factory itself goes on at a stop of a technical failure (src/technical-retry.ts), per
// phase of the job; 0 turns it off. Outside LIMIT_POLICIES: no environment variable sets it. A file
// without it freezes none, and technicalRetries gives the default.
const MAX_TECHNICAL_RETRIES = 3;
const DEFAULT_TECHNICAL_RETRIES = 1;
const technicalFailureRetries = z.int().min(0).max(MAX_TECHNICAL_RETRIES).register(definitions, { default: DEFAULT_TECHNICAL_RETRIES }).optional();
export const technicalRetries = (declared: { readonly technical_failure_retries?: number | undefined }): number => declared.technical_failure_retries ?? DEFAULT_TECHNICAL_RETRIES;

// The job's limits. The three caps the evaluator applies (src/workflow-evaluator.ts), each null
// when off: iterations, the accepted backward and self traversals across all edges; cost_usd, the
// Claude USD; codex_tokens, the Codex input plus output tokens. The rest are the classic progress
// and executor policies the adapters apply; an omitted one sets no policy, but one of LIMIT_POLICIES
// then takes the factory's value at a workflow claim. Each with the setting
// whose config.ts default classic.yaml carries:
// stalled_review_rounds (SF_MAX_ITERATIONS) and stalled_gate_rounds (SF_GATE_MAX_ROUNDS), the
// review and gate rounds without progress; implementer_max_turns (SF_MAX_TURNS);
// implementer_turn_limit_continues (SF_TURN_LIMIT_CONTINUES, 0 turns them off); review_max_turns
// (SF_REVIEW_MAX_TURNS); gate_token_budget (SF_GATE_MAX_TOKENS for every GATE_BUDGET_LINES),
// round.ts's gateBudget (tokens_per_block for every started changed_lines_per_block changed lines, at
// least one block). Three that classic.yaml leaves out: quick_fix_max_lines (SF_QUICK_FIX_MAX_LINES)
// and quick_fix_max_files (SF_QUICK_FIX_MAX_FILES), the changed lines and the files a quick fix may
// have and still skip its review; tool_stall_minutes (SF_TOOL_STALL_MIN), the minutes a command of the
// Implementer may stay open with no process running, 0 for no watch at all. A settings file may set
// each of these nine. calibrated_budget (ADR 0006, "Budget fuse"): a workflow claim freezes the workspace's calibrated thresholds per story point and
// the job warns at the calibrated 2× and stops dispatching at Claude's calibrated 3× or the lower
// absolute cap (calibrated Codex usage only warns; a stop an older snapshot froze still holds); false
// (the default, also when omitted) uses the absolute caps alone. A workspace overlay may set it.
const limits = z.strictObject({
  iterations: positiveInt.nullable(),
  cost_usd: z.number().positive().nullable(),
  codex_tokens: positiveInt.nullable(),
  calibrated_budget: z.boolean().default(false),
  ...limitFields('template'),
  technical_failure_retries: technicalFailureRetries,
});
export type Limits = z.output<typeof limits>;

// Planning (template-only, ADR 0006's planning amendment): the stages before the job's first
// step, described and never run. The factory's planning code runs them as before, the job snapshot
// leaves them out (src/workflow-snapshot.ts) and an overlay cannot set them. Each stage: a stable
// ID, a plain-language label, who acts: its executor, the alternatives or those that act together
// (each { kind, handler } as a binding's; a human one makes it the user's own stage), the stage it
// runs inside (within: the last top-level stage before it), whether it is optional, when it runs
// and what it does in a line each, short facts, the settings it reads by their unresolved names,
// each with the repository code that reads it, and what it records, each with the code that
// writes it. A loop goes back to an earlier stage; its cap names one of the
// stage's settings, resolved by the reader (the Workflow page: the workspace's value). A template may
// also hold the skills of the stages whose agents take some (templateStageSchema).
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

// The references between stages, each problem at its field: IDs once each, within the last
// top-level stage before it (so a stage's sub-stages follow it at once, and the declared order is
// the order shown), a loop back to an earlier stage, its cap one of the stage's settings.
function stageProblems(stages: readonly PlanningStage[]): Array<{ path: (string | number)[]; message: string }> {
  const problems: Array<{ path: (string | number)[]; message: string }> = [];
  const seen = new Map<string, PlanningStage>();
  // The last top-level stage so far: a sub-stage follows it (or its other sub-stages) at once.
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

// A planning block of the stages given (a template's declarations, or the effective workflow's).
const planningOf = <S extends z.ZodType<PlanningStage>>(stage: S) => z.strictObject({ note: text, stages: z.array(stage).min(1) }).superRefine((value, context) => {
  for (const problem of stageProblems(value.stages)) {
    context.addIssue({ code: 'custom', ...problem });
  }
});

// The plan check's policy, set by a workspace overlay's planning.task_check and merged onto
// the template's task_check stage: whether the automatic checks run (enabled; true when omitted), who
// checks (executor: Claude, Codex or both, Claude leading; omitted: Claude, with Codex beside it as
// SF_TASK_CHECK_CODEX and the Task's author decide) and each provider's model and effort (an omitted
// one inherits its setting: SF_REVIEW_MODEL, SF_REVIEW_EFFORT, SF_CODEX_MODEL, SF_CODEX_EFFORT) and
// its skills (installed skills' names, each once; omitted: the template's; empty: none).
// Claude's turns too (max_turns, in the bounds of SF_TASK_CHECK_MAX_TURNS, which an omitted one
// inherits); Codex has none, as time and tokens bound its part. src/task-check-settings.ts reads it.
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

// The plan revision's patch, set by a workspace overlay's planning.plan_revision and merged onto the
// template's plan_revision stage: whether the revision runs (enabled; omitted: whether the
// workspace's workspaces.json entry has plan_revision), who revises (executor: Codex only), its
// model and effort (an omitted one inherits SF_CODEX_MODEL, SF_CODEX_EFFORT on its own), the
// rounds, 1 to MAX_REVISION_ROUNDS (omitted: workspaces.json's plan_revision.rounds) and its skills
// (omitted: the template's; empty: none). force_majors stays in workspaces.json alone.
// src/plan-revision-settings.ts reads it.
export const PLAN_REVISION_STAGE = 'plan_revision';
export const PLAN_REVISION_EXECUTORS = ['codex'] as const;
const planRevisionPolicyFields = {
  enabled: z.boolean().optional(),
  executor: z.enum(PLAN_REVISION_EXECUTORS).optional(),
  model: z.string().regex(MODEL_PATTERN).optional(),
  effort: z.enum(CODEX_EFFORTS).optional(),
  rounds: z.int().min(1).max(MAX_REVISION_ROUNDS).optional(),
  skills: skills.optional(),
};
export const PLAN_REVISION_POLICY_FIELDS = Object.keys(planRevisionPolicyFields) as ReadonlyArray<keyof typeof planRevisionPolicyFields>;
const planRevisionPolicySchema = z.strictObject(planRevisionPolicyFields);
export type PlanRevisionPatch = z.output<typeof planRevisionPolicySchema>;

// The plan approval's mode, set by a workspace overlay's planning.approval and merged onto the
// template's approval stage: advisory (the default, also when omitted: Start and the queue do not
// wait for the approval) or required (a new claim needs the user's approval of the exact saved Task
// revision; src/plan-approval.ts checkPlanApproval). The factory's own workspace stays advisory
// (src/workflow.ts refuses required for it).
export const APPROVAL_STAGE = 'approval';
export const APPROVAL_MODES = ['advisory', 'required'] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];
export const DEFAULT_APPROVAL_MODE: ApprovalMode = 'advisory';
const approvalPolicyFields = { mode: z.enum(APPROVAL_MODES).optional() };
export const APPROVAL_POLICY_FIELDS = Object.keys(approvalPolicyFields) as ReadonlyArray<keyof typeof approvalPolicyFields>;
const approvalPolicySchema = z.strictObject(approvalPolicyFields);

// The plan source, set by a workspace overlay's planning.request and merged onto the template's
// request stage: planner (the default, also when omitted: a planner session writes the Task) or
// jira (New ticket saves a local copy of the Jira issue as the Task, src/setup-ticket.ts, and its
// Refresh reads the issue again). src/planning-source.ts reads it.
export const REQUEST_STAGE = 'request';
export const PLANNING_SOURCES = ['planner', 'jira'] as const;
export type PlanningSource = (typeof PLANNING_SOURCES)[number];
export const DEFAULT_PLANNING_SOURCE: PlanningSource = 'planner';
const requestPolicyFields = { planning_source: z.enum(PLANNING_SOURCES).optional() };
export const REQUEST_POLICY_FIELDS = Object.keys(requestPolicyFields) as ReadonlyArray<keyof typeof requestPolicyFields>;
const requestPolicySchema = z.strictObject(requestPolicyFields);

// The planner's skills, set by a workspace overlay's planning.planner_session and merged onto the
// template's planner_session stage: installed skills' names, each once (omitted: the template's;
// empty: none). src/planning-skills.ts reads them, for the planning copy the workspace's
// and for ChatGPT, which knows no workspace, the shared settings file's.
export const PLANNER_SESSION_STAGE = 'planner_session';
const plannerSessionPolicyFields = { skills: skills.optional() };
export const PLANNER_SESSION_POLICY_FIELDS = Object.keys(plannerSessionPolicyFields) as ReadonlyArray<keyof typeof plannerSessionPolicyFields>;
const plannerSessionPolicySchema = z.strictObject(plannerSessionPolicyFields);

// The policy fields each planning stage may carry once an overlay merged them in; any other stage
// carries none. A template's stage may carry those of them that hold its agents' skills.
const STAGE_POLICY_FIELDS: Readonly<Record<string, readonly string[]>> = {
  [TASK_CHECK_STAGE]: TASK_CHECK_POLICY_FIELDS, [PLAN_REVISION_STAGE]: PLAN_REVISION_POLICY_FIELDS, [APPROVAL_STAGE]: APPROVAL_POLICY_FIELDS, [REQUEST_STAGE]: REQUEST_POLICY_FIELDS,
  [PLANNER_SESSION_STAGE]: PLANNER_SESSION_POLICY_FIELDS,
};
const ALL_POLICY_FIELDS = [...new Set(Object.values(STAGE_POLICY_FIELDS).flat())];

// The policy fields a stage holds that its ID does not allow, each an unknown field.
function unknownPolicyFields(value: PlanningStage, context: z.RefinementCtx): void {
  const allowed = Object.hasOwn(STAGE_POLICY_FIELDS, value.id) ? STAGE_POLICY_FIELDS[value.id]! : [];
  for (const field of ALL_POLICY_FIELDS.filter((name) => !allowed.includes(name) && Object.hasOwn(value, name))) {
    context.addIssue({ code: 'custom', path: [field], message: 'Unknown field.' });
  }
}

// A template's stage: a declared one with the factory's own lists of skills, where a settings file may
// set one too (STAGE_POLICY_FIELDS): the planner's and the plan revision's in skills, each checker's of
// the plan check in claude and codex, which hold nothing else here.
const checkerSkills = z.strictObject({ skills: skills.optional() }).optional();
const templateStageSchema = stageSchema.extend({ skills: skills.optional(), claude: checkerSkills, codex: checkerSkills }).superRefine(unknownPolicyFields);

// An effective planning stage: a declared one, and on the task_check, plan_revision, approval,
// request and planner_session stages alone the policy fields the overlay merged in (each elsewhere an
// unknown field; the plan revision's executor Codex only).
const effectiveStageSchema = stageSchema.extend({
  ...taskCheckPolicyFields, model: planRevisionPolicyFields.model, effort: planRevisionPolicyFields.effort, rounds: planRevisionPolicyFields.rounds, mode: approvalPolicyFields.mode,
  planning_source: requestPolicyFields.planning_source, skills: plannerSessionPolicyFields.skills,
})
  .superRefine((value, context) => {
    unknownPolicyFields(value, context);
    if (value.id === PLAN_REVISION_STAGE && value.executor !== undefined && !(PLAN_REVISION_EXECUTORS as readonly string[]).includes(value.executor)) {
      context.addIssue({ code: 'custom', path: ['executor'], message: `Expected ${PLAN_REVISION_EXECUTORS.map((name) => JSON.stringify(name)).join(' or ')}.` });
    }
  });
export type EffectivePlanningStage = z.output<typeof effectiveStageSchema>;

// The budget of rule files, set by a workspace overlay's planning.rules_max_bytes: the bytes of rule
// file content a job may start with and a plan check gives, in the bounds of SF_RULES_MAX_BYTES, which
// an omitted one inherits. It stands on the planning itself, as no one stage has it.
// src/task-check-settings.ts reads it.
const MAX_RULES_BYTES = 16 * 1024 * 1024;
const rulesBytes = z.int().min(1).max(MAX_RULES_BYTES).optional();
// In the effective workflow, steps is the added steps that read the plan with the plan check, as the
// settings files' insert_after writes them, the shared file's first (src/plan-steps.ts runs them).
const effectivePlanningSchema = planningOf(effectiveStageSchema).safeExtend({ rules_max_bytes: rulesBytes, steps: z.array(stepSchema).optional() });
export type Planning = z.output<typeof effectivePlanningSchema>;

// The fields only a template may hold, by their path; an overlay's are refused as template-only
// (src/workflow.ts): planning's own fields, beside the budget of rule files, the plan check's policy,
// the plan revision's patch, the plan approval's mode, the plan source and the planner's skills an
// overlay may set; and landing whole.
export const TEMPLATE_ONLY_FIELDS: readonly string[] = ['planning.note', 'planning.stages', 'landing'];

// Landing: the stages after the job, described and never run, as planning's (stageSchema): the
// factory's own services run them, the job snapshot leaves them out and an overlay cannot set them. In
// the effective workflow, steps is the workspace's messages after the merge, as its file's insert_after
// writes them, in the file's order.
const landingSchema = planningOf(stageSchema);
const effectiveLandingSchema = landingSchema.safeExtend({ steps: z.array(stepSchema).optional() });

export const templateSchema = z.strictObject({
  schema_version: z.literal(1),
  id,
  facts: ids.refine(distinct, 'Facts must be distinct.').register(definitions, { uniqueItems: true }).optional(),
  bindings,
  limits,
  planning: planningOf(templateStageSchema).optional(),
  flow: groupSchema,
  landing: landingSchema.optional(),
  transitions: z.array(transition).optional(),
});

// A step's patch: the PATCH_FIELDS, and the preview, which only the builtin handover step takes
// (src/workflow.ts checks the target before merging, the effective schema the merged step).
const patch = z.strictObject({
  ...(Object.fromEntries(PATCH_FIELDS.map((field) => [field, stepFields[field].optional()])) as { [K in (typeof PATCH_FIELDS)[number]]: z.ZodOptional<(typeof stepFields)[K]> }),
  preview: previewSchema.optional(),
});

// Who reviews a job and how closely, set by a settings file and never by a template. claude_review:
// which Tasks get the Claude review, in the words of SF_CLAUDE_REVIEW, which decides where no file says
// anything: ticket, only one that says review: claude; always, every one but those that say
// review: codex (src/config.ts's claudeReviewDecision). gate_level, gate_full_paths and
// sensitive_paths: when the Codex gate runs in full and which paths are sensitive, in the words of
// SF_GATE_LEVEL, SF_GATE_FULL_PATHS and SF_SENSITIVE_PATHS, each of which decides where no file says
// anything (src/execution/workflow-step-model.ts's reviewRules). A list takes the place of a lower
// file's and of the setting's whole; an empty one leaves none.
const reviews = z.strictObject({
  claude_review: z.enum(['ticket', 'always']).optional(),
  gate_level: z.enum(['auto', 'full']).optional(),
  gate_full_paths: z.array(text).optional(),
  sensitive_paths: z.array(text).optional(),
});

// A settings file, the shared one or a workspace's own: what it extends (a template, or for a
// workspace's file the shared one) and what it changes.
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
  insert_after: z.array(z.strictObject({ after: id, step: stepSchema })).optional(),
  reviews: reviews.optional(),
  // The budget fuse's switch, the limits a claim resolves and the factory's own attempts, at least one
  // of them; every other limit stays the template's.
  limits: z.strictObject({ calibrated_budget: z.boolean().optional(), ...limitFields('overlay'), technical_failure_retries: technicalFailureRetries })
    // An empty one is refused in the words of a missing calibrated_budget. Not asked of a value already
    // refused (an unknown field alone).
    .refine((value) => Object.keys(value).length > 0, { path: ['calibrated_budget'], error: 'Required field is missing.', when: ({ issues }) => issues.length === 0 }).register(definitions, { minProperties: 1 }).optional(),
});

// The effective workflow (a template with its overlay and a Task's overrides merged, or a job's
// snapshot read back): the template's shape, with the budget of rule files allowed on its planning,
// the plan check's policy on the task_check planning stage alone, the plan revision's patch on the plan_revision stage alone, the plan
// approval's mode on the approval stage alone, the plan source on the request stage alone and the
// planner's skills on the planner_session stage alone; a preview on a builtin handover step alone
// (previewProblems); the steps with the plan check in planning.steps; a workspace's messages in landing.steps; and the settings files' reviews section,
// absent when none of them says anything.
const effectiveOf = (flow: typeof effectiveGroupSchema) => templateSchema.extend({ planning: effectivePlanningSchema.optional(), flow, landing: effectiveLandingSchema.optional(), reviews: reviews.optional() }).superRefine((value, context) => {
  for (const problem of previewProblems(value)) {
    context.addIssue({ code: 'custom', ...problem });
  }
});
export const effectiveWorkflowSchema = effectiveOf(effectiveGroupSchema);
// A pinless snapshot's workflow (written before skill selection), its steps' skills under the rules
// it was written with: IDs of the ID pattern, repeats allowed (the graph's skill rules skipped too).
export const legacyEffectiveWorkflowSchema = effectiveOf(flowSchemas(effectiveStepSchema.extend({ skills: ids.optional() })).group);

// Whether a step is the builtin hand-over by its workflow's bindings: its executor bound as kind
// builtin and its action bound to the handover handler.
export function isBuiltinHandover(bindings: Template['bindings'], step: Pick<Step, 'executor' | 'action'>): boolean {
  const executor = Object.hasOwn(bindings.executors ?? {}, step.executor) ? bindings.executors![step.executor] : undefined;
  const action = Object.hasOwn(bindings.actions ?? {}, step.action) ? bindings.actions![step.action] : undefined;
  return executor?.kind === 'builtin' && action?.handler === PREVIEW_HANDLER;
}

// The preview's command binding when it is a shell command without credentials; undefined otherwise.
export function previewCommand(bindings: Template['bindings'], name: string): string | undefined {
  const command = Object.hasOwn(bindings.commands ?? {}, name) ? bindings.commands![name] : undefined;
  if (command === undefined || !('shell' in command) || Object.keys(command.credentials ?? {}).length > 0) {
    return undefined;
  }
  return command.shell;
}

// The overlay's step patches that set a preview on a template step that is not, as the template
// declares it (before any overlay change), the builtin hand-over; by step ID, in the patches' order.
// A patch of a step the template does not have is refused by the merge itself.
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

// The problems of the previews in an effective workflow, each at its field: a preview on a step that
// is not the builtin hand-over, and a command that names no credential-free shell binding.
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
    if (previewCommand(workflow.bindings, node.preview.command) === undefined) {
      problems.push({ path: [...path, 'preview', 'command'], message: 'The preview\'s command must be a shell command binding without credentials.' });
    }
  };
  visit(workflow.flow, ['flow']);
  return problems;
}

const workflowFileSchema = z.xor([templateSchema, overlaySchema]);

// The effective workflow; a template's own value is one too.
export type Template = z.output<typeof effectiveWorkflowSchema>;

// The plan approval's effective mode in a workflow: its approval stage's mode; advisory when the
// stage states none or the workflow has no approval stage.
export function approvalMode(workflow: Template): ApprovalMode {
  return workflow.planning?.stages.find((stage) => stage.id === APPROVAL_STAGE)?.mode ?? DEFAULT_APPROVAL_MODE;
}

// The plan source in a workflow: its request stage's planning_source; planner when the stage states
// none or the workflow has no request stage.
export function planningSource(workflow: Template): PlanningSource {
  return workflow.planning?.stages.find((stage) => stage.id === REQUEST_STAGE)?.planning_source ?? DEFAULT_PLANNING_SOURCE;
}

// The JSON Schema (Draft 2020-12) of a workflow file's input, template or overlay.
export function workflowJsonSchema(): Record<string, unknown> {
  const { $schema, ...rest } = z.toJSONSchema(workflowFileSchema, { target: 'draft-2020-12', io: 'input', metadata: definitions });
  return { $schema, $id: SCHEMA_ID, ...rest };
}
