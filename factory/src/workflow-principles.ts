// Admit a Task's design claim and freeze it in the snapshot (ADR 0006, "Principles and proof").
// Every waiver needs approval of the exact Task text, whatever the workspace's approval mode.
import { FactoryError } from './errors.js';
import { checkPlanApproval, PLAN_APPROVAL_REQUIRED } from './plan-approval.js';
import { PROTOTYPE_FILE, publishJobPrototype, readClaimPrototype } from './prototypes.js';
import type { PlanApprovalCheck } from './queue-plan.js';
import { lookTask, type LookReads, lookWorkspace } from './queue-reads.js';
import { scrubCredentials } from './redact.js';
import type { Workspace } from './registry.js';
import { parseFrontMatter, taskSha256 } from './task-file.js';
import { DESIGN_KEYS, type DesignKey, rawHeaderKeys } from './task-workflow.js';
import type { TicketHistory } from './ticket-history.js';
import { designReviewHolds } from './workflow-quality.js';
import type { Template } from './workflow-schema.js';

export const PRINCIPLE_OF = { ui: 'experience_first', redesign: 'redesign_from_first_principles', nontrivial: 'build_the_lever' } as const;
export type PlanFlag = keyof typeof PRINCIPLE_OF;
export type PrincipleId = (typeof PRINCIPLE_OF)[PlanFlag];
const FLAGS = Object.keys(PRINCIPLE_OF) as PlanFlag[];
const PRINCIPLES = Object.values(PRINCIPLE_OF) as PrincipleId[];
export const REVIEW_PRINCIPLES: readonly PrincipleId[] = ['redesign_from_first_principles', 'build_the_lever'];
export const MAX_REASON_CHARS = 500;
export const WAIVER_APPROVAL_MESSAGE = 'Approve the exact Task revision to use its principle exceptions.';
// Launches mount the verified prototype here read-only.
export const PROTOTYPE_MOUNT = '/tmp/sf-prototype';

export interface DesignClaim {
  flags: PlanFlag[];
  prototype: { name: string; sha256: string } | null;
  // In the Task's JSON key order.
  exceptions: Map<PrincipleId, string>;
}

// Principles follow the Task's flag order.
export interface DesignPrinciples {
  version: 1;
  flags: PlanFlag[];
  principles: Array<{ id: PrincipleId; waived: boolean; reason: string | null }>;
  approval: { task_sha256: string; approved_at: string } | null;
  prototype: { name: string; sha256: string } | null;
}

const SHA256 = /^[0-9a-f]{64}$/;
const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?Z$/;
// Round-trip the fields because Date normalizes out-of-range values.
function isoUtc(text: string): boolean {
  const parts = ISO_UTC.exec(text)?.slice(1).map(Number);
  if (parts === undefined) {
    return false;
  }
  const [year, month, day, hour, minute, second] = parts as [number, number, number, number, number, number];
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day && date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second;
}
// The length limit counts Unicode code points.
const reasonFits = (reason: string): boolean => reason.trim() !== '' && [...reason].length <= MAX_REASON_CHARS;
const invalid = (key: DesignKey): FactoryError => new FactoryError('invalid_content', `Invalid design claim in ${key}.`);

function jsonString(text: string, at: number): { value: string; end: number } | undefined {
  const match = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  match.lastIndex = at;
  const found = match.exec(text);
  return found === null ? undefined : { value: JSON.parse(found[0]) as string, end: at + found[0].length };
}

// Read the raw value so a trailing comment is rejected. JSON.parse alone loses duplicate keys.
function exceptionObject(raw: string): Array<[string, string]> | undefined {
  const text = raw.trim();
  const skip = (at: number): number => {
    while (at < text.length && ' \t\n\r'.includes(text[at]!)) {
      at += 1;
    }
    return at;
  };
  let at = skip(0);
  if (text[at] !== '{') {
    return undefined;
  }
  const entries: Array<[string, string]> = [];
  at = skip(at + 1);
  if (text[at] === '}') {
    return skip(at + 1) === text.length ? entries : undefined;
  }
  for (;;) {
    const key = jsonString(text, at);
    if (key === undefined || text[skip(key.end)] !== ':') {
      return undefined;
    }
    const value = jsonString(text, skip(skip(key.end) + 1));
    if (value === undefined || entries.some(([seen]) => seen === key.value)) {
      return undefined;
    }
    entries.push([key.value, value.value]);
    at = skip(value.end);
    if (text[at] === '}') {
      return skip(at + 1) === text.length ? entries : undefined;
    }
    if (text[at] !== ',') {
      return undefined;
    }
    at = skip(at + 1);
  }
}

// An omitted list is empty. Undefined means malformed.
function flagList(value: string | undefined): PlanFlag[] | undefined {
  if (value === undefined) {
    return [];
  }
  const match = /^\[(.*)\]$/.exec(value);
  if (match === null) {
    return undefined;
  }
  if (match[1]!.trim() === '') {
    return [];
  }
  const flags = match[1]!.split(',').map((item) => item.trim());
  return flags.every((flag) => (FLAGS as string[]).includes(flag)) && new Set(flags).size === flags.length ? flags as PlanFlag[] : undefined;
}

// Undefined means no claim. Malformed keys raise invalid_content.
export function designClaim(content: string): DesignClaim | undefined {
  // Reject design keys with or after a lone CR, U+2028 or U+2029 on their line so a malformed
  // claim cannot pass as absent.
  const raw = rawHeaderKeys(content, new Set(DESIGN_KEYS));
  for (const key of DESIGN_KEYS) {
    const found = raw.get(key);
    if (found !== undefined && (found.repeated || found.continued || found.broken)) {
      throw invalid(key);
    }
  }
  // Flags and prototype use the usual quote and comment stripping. Waivers use the raw JSON.
  const fields = parseFrontMatter(content) ?? new Map<string, string>();
  const flags = flagList(fields.get('plan_flags'));
  if (flags === undefined) {
    throw invalid('plan_flags');
  }
  if (flags.length === 0 && !raw.has('prototype') && !raw.has('principle_exceptions')) {
    return undefined;
  }
  let prototype: DesignClaim['prototype'] = null;
  if (raw.has('prototype')) {
    const match = /^([^@]+)@([0-9a-f]{64})$/.exec(fields.get('prototype') ?? '');
    if (match === null || !PROTOTYPE_FILE.test(match[1]!)) {
      throw invalid('prototype');
    }
    prototype = { name: match[1]!, sha256: match[2]! };
  }
  const exceptions = new Map<PrincipleId, string>();
  if (raw.has('principle_exceptions')) {
    const flagged = flags.map((flag) => PRINCIPLE_OF[flag]) as string[];
    const entries = exceptionObject(raw.get('principle_exceptions')!.raw);
    const fits = ([id, reason]: [string, string]): boolean => flagged.includes(id) && reasonFits(reason);
    if (entries === undefined || entries.length === 0 || !entries.every(fits)) {
      throw invalid('principle_exceptions');
    }
    for (const [id, reason] of entries) {
      exceptions.set(id as PrincipleId, reason);
    }
  }
  const needsPrototype = flags.includes('ui') && !exceptions.has('experience_first');
  if (needsPrototype !== (prototype !== null)) {
    throw invalid('prototype');
  }
  return { flags, prototype, exceptions };
}

export function admitDesign(content: string): DesignClaim | undefined {
  return designClaim(content);
}

export const reviewedPrinciples = (policy: DesignPrinciples | undefined): PrincipleId[] => (policy?.principles ?? []).filter((item) => !item.waived && REVIEW_PRINCIPLES.includes(item.id)).map((item) => item.id);

function claimOf(content: string): DesignClaim | undefined {
  try {
    return designClaim(content);
  } catch { // A malformed claim is treated as absent here and refused at admission.
    return undefined;
  }
}

export const hasWaivers = (content: string): boolean => (claimOf(content)?.exceptions.size ?? 0) > 0;

// For a valid design claim, Start uses the exact admitted text for the job's first Task copies.
export const claimsDesign = (content: string): boolean => claimOf(content) !== undefined;

// Design errors, including unapproved waivers, take precedence over workspace approval on Start.
export function touchesDesign(content: string): boolean {
  try {
    return designClaim(content) !== undefined;
  } catch { // A malformed claim also gets its admission error first.
    return true;
  }
}

// Use the first approval of the exact Task text. A missing approval, unreadable history or an
// invalid UTC timestamp raises plan_approval_required.
export async function waiverApproval(history: Pick<TicketHistory, 'approvedAt'>, workspace: string, ticket: string, content: string): Promise<{ task_sha256: string; approved_at: string }> {
  const sha256 = taskSha256(content);
  const approvedAt = await history.approvedAt(workspace, ticket, sha256).catch(() => undefined);
  if (approvedAt === undefined || !isoUtc(approvedAt)) {
    throw new FactoryError(PLAN_APPROVAL_REQUIRED, WAIVER_APPROVAL_MESSAGE);
  }
  return { task_sha256: sha256, approved_at: approvedAt };
}

export interface DesignContext {
  workspace: string;
  ticket: string;
  history: Pick<TicketHistory, 'approvedAt'>;
  planningDir: () => string; // Resolved only for a prototype.
}

export interface PreparedDesign {
  policy: DesignPrinciples;
  prototype?: Buffer;
}

// Check waivers before reading the prototype so a missing approval wins.
export async function prepareDesign(content: string, context: DesignContext): Promise<PreparedDesign | undefined> {
  const claim = admitDesign(content);
  if (claim === undefined) {
    return undefined;
  }
  const approval = claim.exceptions.size === 0 ? null : await waiverApproval(context.history, context.workspace, context.ticket, content);
  const policy: DesignPrinciples = {
    version: 1, flags: claim.flags, approval, prototype: claim.prototype,
    principles: claim.flags.map((flag) => {
      const id = PRINCIPLE_OF[flag];
      const reason = claim.exceptions.get(id);
      return { id, waived: reason !== undefined, reason: reason === undefined ? null : scrubCredentials(reason) };
    }),
  };
  if (claim.prototype === null) {
    return { policy };
  }
  return { policy, prototype: await readClaimPrototype(context.planningDir, context.workspace, context.ticket, claim.prototype.name, claim.prototype.sha256) };
}

// Hold verified prototype bytes by digest so publication never rereads the planning copy.
export class DesignFreeze {
  readonly #verified = new Map<string, Buffer>();

  constructor(readonly context: DesignContext) {}

  async prepare(content: string): Promise<PreparedDesign | undefined> {
    const prepared = await prepareDesign(content, this.context);
    if (prepared?.prototype !== undefined) {
      this.#verified.set(prepared.policy.prototype!.sha256, prepared.prototype);
    }
    return prepared;
  }

  // Every delivery route must include a Design review that covers all unwaived review principles.
  routes(snapshot: Buffer): Buffer {
    const { workflow, design_principles: policy } = (JSON.parse(snapshot.toString('utf8')) as { payload: { workflow: Template; design_principles?: DesignPrinciples } }).payload;
    const judged = reviewedPrinciples(policy);
    if (judged.length === 0 || designReviewHolds(workflow, judged)) {
      return snapshot;
    }
    // If separate reviews cover each principle, name the first to report the missing joint review.
    const missing = judged.find((id) => !designReviewHolds(workflow, [id])) ?? judged[0]!;
    throw new FactoryError('invalid_content', `${missing} needs an enabled design review on every delivery route.`);
  }

  // Publish before the snapshot and job record so a published claim has its pinned prototype.
  async publish(jobDir: string, snapshot: Buffer): Promise<void> {
    const policy = (JSON.parse(snapshot.toString('utf8')) as { payload: { design_principles?: DesignPrinciples } }).payload.design_principles;
    if (policy?.prototype == null) {
      return;
    }
    const bytes = this.#verified.get(policy.prototype.sha256);
    await (bytes === undefined ? Promise.reject(new Error('unverified')) : publishJobPrototype(jobDir, policy.prototype.name, bytes)).catch((error: unknown) => {
      console.error(error);
      throw new FactoryError('start_failed', 'The job\'s prototype could not be written.');
    });
  }
}

export function parseDesignPrinciples(value: unknown): DesignPrinciples | undefined {
  const record = (item: unknown): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item);
  const keys = (item: Record<string, unknown>, names: string[]): boolean => Object.keys(item).length === names.length && names.every((name) => Object.hasOwn(item, name));
  if (!record(value) || !keys(value, ['version', 'flags', 'principles', 'approval', 'prototype']) || value.version !== 1) {
    return undefined;
  }
  const { flags, principles, approval, prototype } = value;
  if (!Array.isArray(flags) || flags.length === 0 || !flags.every((flag) => typeof flag === 'string' && (FLAGS as string[]).includes(flag)) || new Set(flags).size !== flags.length) {
    return undefined;
  }
  const ids = (flags as PlanFlag[]).map((flag) => PRINCIPLE_OF[flag]);
  const principleValid = (item: unknown, index: number): boolean => record(item) && keys(item, ['id', 'waived', 'reason']) && item.id === ids[index] && typeof item.waived === 'boolean'
    && (item.waived ? typeof item.reason === 'string' && reasonFits(item.reason) : item.reason === null);
  if (!Array.isArray(principles) || principles.length !== ids.length || !principles.every(principleValid)) {
    return undefined;
  }
  const typed = principles as DesignPrinciples['principles'];
  const waived = typed.some((item) => item.waived);
  const approvalValid = approval === null ? !waived : waived && record(approval) && keys(approval, ['task_sha256', 'approved_at']) && typeof approval.task_sha256 === 'string' && SHA256.test(approval.task_sha256)
    && typeof approval.approved_at === 'string' && isoUtc(approval.approved_at);
  const pinned = typed.some((item) => item.id === 'experience_first' && !item.waived);
  const prototypeValid = prototype === null ? !pinned : pinned && record(prototype) && keys(prototype, ['name', 'sha256']) && typeof prototype.name === 'string' && PROTOTYPE_FILE.test(prototype.name)
    && typeof prototype.sha256 === 'string' && SHA256.test(prototype.sha256);
  if (!approvalValid || !prototypeValid) {
    return undefined;
  }
  return value as unknown as DesignPrinciples;
}

export function designBlock(policy: DesignPrinciples | undefined): string {
  if (policy === undefined) {
    return '';
  }
  const lines: string[] = [];
  const standing = policy.principles.find((item) => item.id === 'experience_first' && !item.waived);
  if (standing !== undefined && policy.prototype !== null) {
    lines.push(`For experience_first, read the approved prototype at ${PROTOTYPE_MOUNT}/${policy.prototype.name} before editing the UI. Use it as the reference for the UI’s layout and interactions. The prototype is read-only.`);
  }
  for (const id of PRINCIPLES) {
    if (policy.principles.some((item) => item.id === id && item.waived)) {
      lines.push(`The user waived ${id} for this run.`);
    }
  }
  return lines.length === 0 ? '' : ['<design-principles>', 'Follow this run’s frozen design policy.', ...lines, '</design-principles>'].join('\n');
}

export function withDesign(prompt: string, policy: DesignPrinciples | undefined): string {
  const block = designBlock(policy);
  return block === '' ? prompt : `${block}\n\n${prompt}`;
}

// Queue views check waivers so they can show the approval hold before Start.
// Scheduling leaves the waiver check to Start, where a refusal holds the entry for that pass.
export function queuePlanApproval(history: TicketHistory, resolve: (workspace: string) => Promise<Workspace>, configRoot: () => string): PlanApprovalCheck {
  return async (workspaceName, ticket, reads?: LookReads) => {
    const workspace = await lookWorkspace(reads, workspaceName, resolve);
    await checkPlanApproval(workspace, ticket, configRoot(), history, undefined, reads);
    const content = reads === undefined ? undefined : await lookTask(reads, workspace, ticket);
    if (content !== undefined && hasWaivers(content)) {
      await waiverApproval(history, workspaceName, ticket, content);
    }
  };
}
