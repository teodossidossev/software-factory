// A Task's design claim (ADR 0006, "Principles and proof"): three front-matter keys, admitted at
// every new claim, waived only by the user's approval of the exact Task text, and frozen into the
// job's workflow snapshot as design_principles.
//
// plan_flags: a bracketed, comma-separated list of distinct bare flags (ui, redesign, nontrivial),
// each selecting one principle (PRINCIPLE_OF); omitted or [] is empty. prototype: a PROTOTYPE_FILE
// name, @ and the bytes' lowercase SHA-256; required while experience_first is flagged and not
// waived, forbidden otherwise. Both read as parseFrontMatter reads every key (a trailing comment and
// one pair of outer quotes dropped). principle_exceptions: one nonempty JSON object on the raw line
// (nothing after it, a comment included), whose distinct keys each name a flagged principle and
// waive it in full, each with a reason of 1 to 500 characters that is not blank. Each key takes one
// line, given once, with no lone carriage return, U+2028 or U+2029 in it or before it on its line (src/task-workflow.ts's
// rawHeaderKeys: such a key is refused, never read as absent; a reason may still hold them as JSON escapes). A design claim is a nonempty flag list or
// either other key; anything else claims nothing and the job runs as it always did.
//
// Admission, in order: a malformed key (invalid_content naming it), a valid claim on the classic
// engine (design_needs_workflow). Then each waiver
// needs a plan_approved entry of the ticket's History for the exact Task text's SHA-256, in every
// workspace (plan_approval_required). The prototype is read from the planning folder and checked
// against its declared SHA-256 (src/prototypes.ts's readClaimPrototype), and the verified bytes
// published in the job's folder before its snapshot and record (DesignFreeze). An unwaived review
// principle is admitted only on a built snapshot whose every delivery route holds a Design review of
// it (DesignFreeze's routes, invalid_content naming the principle).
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

// Each flag and the principle it selects, in mapping order.
export const PRINCIPLE_OF = { ui: 'experience_first', redesign: 'redesign_from_first_principles', nontrivial: 'build_the_lever' } as const;
export type PlanFlag = keyof typeof PRINCIPLE_OF;
export type PrincipleId = (typeof PRINCIPLE_OF)[PlanFlag];
const FLAGS = Object.keys(PRINCIPLE_OF) as PlanFlag[];
const PRINCIPLES = Object.values(PRINCIPLE_OF) as PrincipleId[];
// The principles a fresh Design review judges.
export const REVIEW_PRINCIPLES: readonly PrincipleId[] = ['redesign_from_first_principles', 'build_the_lever'];
export const DESIGN_NEEDS_WORKFLOW = 'design_needs_workflow';
export const MAX_REASON_CHARS = 500;
// The refusal of a waiver without the approval of the exact Task text.
export const WAIVER_APPROVAL_MESSAGE = 'Approve the exact Task revision to use its principle exceptions.';
// Where a launch mounts the job's prototype, read-only.
export const PROTOTYPE_MOUNT = '/tmp/sf-prototype';

// A Task's design claim, as its keys say.
export interface DesignClaim {
  flags: PlanFlag[];
  prototype: { name: string; sha256: string } | null;
  // The waived principles and their reasons, in the object's order.
  exceptions: Map<PrincipleId, string>;
}

// The frozen policy of a job's snapshot (design_principles): flags in the Task's order, one
// principle per flag in that order, the waivers' approval and the prototype pinned.
export interface DesignPrinciples {
  version: 1;
  flags: PlanFlag[];
  principles: Array<{ id: PrincipleId; waived: boolean; reason: string | null }>;
  approval: { task_sha256: string; approved_at: string } | null;
  prototype: { name: string; sha256: string } | null;
}

const SHA256 = /^[0-9a-f]{64}$/;
const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?Z$/;
// Whether text is an ISO-8601 UTC time of the calendar: its form, and a date and time that exist (no 2026-02-30, no 24:00).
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
// Whether a waiver's reason fits: not blank, at most MAX_REASON_CHARS characters (code points).
const reasonFits = (reason: string): boolean => reason.trim() !== '' && [...reason].length <= MAX_REASON_CHARS;
const invalid = (key: DesignKey): FactoryError => new FactoryError('invalid_content', `Invalid design claim in ${key}.`);

// One JSON string at text[at], decoded, and where it ends; undefined when none is there.
function jsonString(text: string, at: number): { value: string; end: number } | undefined {
  const match = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  match.lastIndex = at;
  const found = match.exec(text);
  return found === null ? undefined : { value: JSON.parse(found[0]) as string, end: at + found[0].length };
}

// principle_exceptions' raw text: one JSON object of string values with distinct decoded keys and
// nothing after it; undefined when it is not.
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

// plan_flags' value: the flags in order, [] for [] or no key; undefined when malformed.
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

// The Task's design claim; undefined when it claims nothing. invalid_content naming the first
// malformed key, a prototype missing or forbidden included.
export function designClaim(content: string): DesignClaim | undefined {
  const raw = rawHeaderKeys(content, new Set(DESIGN_KEYS));
  for (const key of DESIGN_KEYS) {
    const found = raw.get(key);
    if (found !== undefined && (found.repeated || found.continued || found.broken)) {
      throw invalid(key);
    }
  }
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

// The claim the engine admits (the file's header, its refusals in order); undefined for none.
export function admitDesign(content: string, engine: 'classic' | 'workflow'): DesignClaim | undefined {
  const claim = designClaim(content);
  if (claim === undefined) {
    return undefined;
  }
  if (engine === 'classic') {
    throw new FactoryError(DESIGN_NEEDS_WORKFLOW, 'The design principles need the workflow engine.');
  }
  return claim;
}

// The principles of a frozen policy a fresh review must judge: the unwaived review principles, in
// the policy's order; none without a policy.
export const reviewedPrinciples = (policy: DesignPrinciples | undefined): PrincipleId[] => (policy?.principles ?? []).filter((item) => !item.waived && REVIEW_PRINCIPLES.includes(item.id)).map((item) => item.id);

// The Task's claim, undefined for none or one that does not parse (admission refuses it).
function claimOf(content: string): DesignClaim | undefined {
  try {
    return designClaim(content);
  } catch { // malformed: the claim's admission refuses it
    return undefined;
  }
}

// Whether the Task waives a principle (a claim that does not parse waives none).
export const hasWaivers = (content: string): boolean => (claimOf(content)?.exceptions.size ?? 0) > 0;

// Whether the Task makes a design claim that parses: a Start then carries its exact admitted text into the job's first copies.
export const claimsDesign = (content: string): boolean => claimOf(content) !== undefined;

// Whether the Task makes a design claim, one that does not parse included: Start then checks the workspace's approval after the
// claim's admission (its own refusals and a waiver's message first); a Task without one keeps the workspace's approval first.
export function touchesDesign(content: string): boolean {
  try {
    return designClaim(content) !== undefined;
  } catch { // a malformed claim is a claim
    return true;
  }
}

// The approval of the exact text (content) a waiver needs: the first plan_approved entry of its
// SHA-256 in the ticket's History, its time as recorded there. plan_approval_required when there is
// none, the History cannot be read or the time is not ISO-8601 UTC.
export async function waiverApproval(history: Pick<TicketHistory, 'approvedAt'>, workspace: string, ticket: string, content: string): Promise<{ task_sha256: string; approved_at: string }> {
  const sha256 = taskSha256(content);
  const approvedAt = await history.approvedAt(workspace, ticket, sha256).catch(() => undefined);
  if (approvedAt === undefined || !isoUtc(approvedAt)) {
    throw new FactoryError(PLAN_APPROVAL_REQUIRED, WAIVER_APPROVAL_MESSAGE);
  }
  return { task_sha256: sha256, approved_at: approvedAt };
}

// What a new claim needs to admit and freeze the Task's design claim.
export interface DesignContext {
  workspace: string;
  ticket: string;
  history: Pick<TicketHistory, 'approvedAt'>;
  // The configured planning folder, resolved only for a prototype claim (src/config.ts planningDir).
  planningDir: () => string;
}

// A claim's frozen policy and its prototype's verified bytes (none without a prototype).
export interface PreparedDesign {
  policy: DesignPrinciples;
  prototype?: Buffer;
}

// The design claim of content admitted under engine, its waivers' approval checked and its
// prototype read and verified; undefined for no claim.
export async function prepareDesign(content: string, engine: 'classic' | 'workflow', context: DesignContext): Promise<PreparedDesign | undefined> {
  const claim = admitDesign(content, engine);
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

// The verified prototype bytes of one Start or Restart, between their checks and the claim: the
// snapshot names them by SHA-256, so bytes held under that digest are the ones verified.
export class DesignFreeze {
  readonly #verified = new Map<string, Buffer>();

  constructor(readonly context: DesignContext) {}

  // prepareDesign, its prototype's bytes held for publish.
  async prepare(content: string, engine: 'classic' | 'workflow'): Promise<PreparedDesign | undefined> {
    const prepared = await prepareDesign(content, engine, this.context);
    if (prepared?.prototype !== undefined) {
      this.#verified.set(prepared.policy.prototype!.sha256, prepared.prototype);
    }
    return prepared;
  }

  // The claim's built snapshot, given back once every delivery route of its frozen workflow holds a
  // Design review of each unwaived review principle; invalid_content naming the first one that none covers.
  routes(snapshot: Buffer): Buffer {
    const { workflow, design_principles: policy } = (JSON.parse(snapshot.toString('utf8')) as { payload: { workflow: Template; design_principles?: DesignPrinciples } }).payload;
    const judged = reviewedPrinciples(policy);
    if (judged.length === 0 || designReviewHolds(workflow, judged)) {
      return snapshot;
    }
    // Each may be held by a review of its own while none judges them together: the first is named then.
    const missing = judged.find((id) => !designReviewHolds(workflow, [id])) ?? judged[0]!;
    throw new FactoryError('invalid_content', `${missing} needs an enabled design review on every delivery route.`);
  }

  // Publishes the prototype the claim's prepared snapshot bytes pin into the job's folder; nothing
  // without one. start_failed when it cannot be written.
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

// design_principles read back: its shape and the consistency of its parts, else undefined.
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

// The block an Implement or Fix turn's prompt carries after any skills block: the prototype's line
// while experience_first stands, one line per waived principle in mapping order; '' when neither.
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

// The turn's prompt with the design block (designBlock) first; the prompt alone without one.
export function withDesign(prompt: string, policy: DesignPrinciples | undefined): string {
  const block = designBlock(policy);
  return block === '' ? prompt : `${block}\n\n${prompt}`;
}

// The run queue's approval check of a queued ticket's saved Task text (sf serve, sf health): the
// approval its workspace requires (checkPlanApproval); in a view (reads: its shared reads), in every
// mode, its waivers' approval too, so a row Start would refuse for it shows plan approval required.
// The scheduler and Start anyway (no reads) check only the workspace's approval: an unapproved
// waiver in advisory mode reaches Start's own claim check, whose refusal holds the entry for the pass
// (src/queue.ts); in required mode the workspace's approval of the exact text is the waiver's.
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
