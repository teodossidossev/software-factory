// The runtime schema of a workflow file, version 1, and the JSON Schema generated from it
// (workflows/workflow-v1.schema.json, written by npm run workflow-schema). A file is either a
// template (factory/workflows/<id>.yaml: the whole flow) or an overlay (a workspace's
// workflows/<workspace>.yaml in the settings folder: extends one template and changes only what
// differs, by step ID). The schema checks the shape alone; references between parts, executor
// compatibility, the effort ladder and the flow's graph are src/workflow-graph.ts's.
import { z } from 'zod';
import type { CodexEffort, ReviewEffort } from './config.js';

const SCHEMA_ID = 'urn:software-factory:workflow:v1';
const ID_PATTERN =/^[a-z][a-z0-9_-]*$/;

// The effort ladder of the Codex and Claude handlers, ascending (config.ts's SF_CODEX_EFFORT and
// SF_REVIEW_EFFORT values): Claude has max above xhigh.
export const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const satisfies readonly CodexEffort[];
export const CLAUDE_EFFORTS = [...CODEX_EFFORTS, 'max'] as const satisfies readonly ReviewEffort[];

const EXECUTOR_KINDS = ['agent', 'command', 'builtin', 'human'] as const;
const STATUSES = ['pass', 'findings', 'fail', 'needs_human'] as const;
const FLOORS = ['tests', 'e2e', 'review', 'evidence'] as const;
const COMMAND_SETTINGS = ['test_command', 'e2e_command'] as const;
// The fields an overlay may set on a template step, each replaced whole.
export const PATCH_FIELDS = ['executor', 'action', 'model', 'effort', 'timeout_ms', 'principles', 'budget', 'when', 'session', 'escalate', 'enabled', 'command', 'lock', 'ports'] as const;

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
// definition ($defs, the recursive parts); uniqueItems marks a list that refuses repeats.
const definitions = z.registry<{ id?: string; uniqueItems?: true }>();

export type Predicate =
  | { fact: string; equals: boolean }
  | { result: string; status: Status }
  | { all: Predicate[] }
  | { any: Predicate[] }
  | { not: Predicate };

const predicateSchema:z.ZodType<Predicate> = z.xor([
  z.strictObject({ fact: id, equals: z.boolean() }),
  z.strictObject({ result: id, status }),
  z.strictObject({ get all() { return z.array(predicateSchema); } }),
  z.strictObject({ get any() { return z.array(predicateSchema); } }),
  z.strictObject({ get not() { return predicateSchema; } }),
]);

const session = z.xor([z.literal('fresh'), z.strictObject({ resume: id })]);
const budget = z.strictObject({ cost_usd: z.number().optional(), codex_tokens: z.int().optional() });
const ports = z.array(z.int().min(1).max(65_535)).refine(distinct, 'Ports must be distinct.').register(definitions, { uniqueItems: true });

// The fields both a template step and an overlay's patch may hold, with their types.
const stepFields = {
  executor: id,
  action: id,
  model: text.nullable(),
  effort: text.nullable(),
  timeout_ms: positiveInt.nullable(),
  principles: ids,
  budget,
  when: predicateSchema,
  session,
  escalate: z.boolean(),
  enabled: z.boolean(),
  command: id,
  lock: text.nullable(),
  ports,
};

const stepSchema =z.strictObject({
  id,
  executor: stepFields.executor,
  action: stepFields.action,
  model: stepFields.model.optional(),
  effort: stepFields.effort.optional(),
  timeout_ms: stepFields.timeout_ms.optional(),
  skills: ids.optional(),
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
});

export type Step = z.output<typeof stepSchema>;
type Status =(typeof STATUSES)[number];
export type Group = { id: string; kind: 'sequential'; children: Node[] } | { id: string; kind: 'parallel'; join: 'all_pass'; children: Node[] };
export type Node = Group | Step;

// A group has a kind; a step has none.
export const isGroup = (node: Node): node is Group => 'kind' in node;

const sequentialSchema = z.strictObject({
  id,
  kind: z.literal('sequential'),
  get children(): z.ZodArray<typeof nodeSchema> { return z.array(nodeSchema); },
});
const parallelSchema = z.strictObject({
  id,
  kind: z.literal('parallel'),
  join: z.literal('all_pass').default('all_pass'),
  get children(): z.ZodArray<typeof nodeSchema> { return z.array(nodeSchema); },
});
const groupSchema = z.xor([sequentialSchema, parallelSchema]);
const nodeSchema: z.ZodType<Node, unknown> = z.xor([sequentialSchema, parallelSchema, stepSchema]);

predicateSchema.register(definitions, { id: 'predicate' });
sequentialSchema.register(definitions, { id: 'sequential_group' });
parallelSchema.register(definitions, { id: 'parallel_group' });
nodeSchema.register(definitions, { id: 'node' });

const cap = z.xor([positiveInt, z.strictObject({ setting: z.literal('SF_MAX_ITERATIONS'), counter: z.literal('stalled_review_rounds') })]);
const transition = z.strictObject({
  id,
  from: z.strictObject({ node: id, status }),
  to: id,
  when: predicateSchema.optional(),
  cap: cap.optional(),
});

const executor = z.strictObject({ kind: z.enum(EXECUTOR_KINDS), handler: id });
const action = z.strictObject({ executor: id, handler: id, settings: z.record(text, text).optional() });
const credentials = z.record(envName, z.strictObject({ env: envName })).optional();
const command = z.xor([
  z.strictObject({ shell: text, credentials }),
  z.strictObject({ setting: z.enum(COMMAND_SETTINGS), credentials }),
]);
const bindings = z.strictObject({
  executors: z.record(id, executor).optional(),
  actions: z.record(id, action).optional(),
  commands: z.record(id, command).optional(),
});

const limits = z.strictObject({
  iterations: positiveInt.nullable(),
  cost_usd: z.number().positive().nullable(),
  codex_tokens: positiveInt.nullable(),
});

export const templateSchema = z.strictObject({
  schema_version: z.literal(1),
  id,
  facts: ids.refine(distinct, 'Facts must be distinct.').register(definitions, { uniqueItems: true }).optional(),
  bindings,
  limits,
  flow: groupSchema,
  transitions: z.array(transition).optional(),
});

const patch = z.strictObject(Object.fromEntries(PATCH_FIELDS.map((field) => [field, stepFields[field].optional()])) as { [K in (typeof PATCH_FIELDS)[number]]: z.ZodOptional<(typeof stepFields)[K]> });

export const overlaySchema = z.strictObject({
  schema_version: z.literal(1),
  extends: id,
  bindings: bindings.optional(),
  steps: z.record(id, patch).optional(),
  insert_after: z.array(z.strictObject({ after: id, step: stepSchema })).optional(),
});

const workflowFileSchema = z.xor([templateSchema, overlaySchema]);

export type Template = z.output<typeof templateSchema>;

// The JSON Schema (Draft 2020-12) of a workflow file's input, template or overlay.
export function workflowJsonSchema(): Record<string, unknown> {
  const { $schema, ...rest } = z.toJSONSchema(workflowFileSchema, { target: 'draft-2020-12', io: 'input', metadata: definitions });
  return { $schema, $id: SCHEMA_ID, ...rest };
}
