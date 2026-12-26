import type { Answer, Command, Result } from './commands.js';
import { SHA256 } from './plan-approval.js';
import { WORKSPACE_NAME_PATTERN } from './registry.js';
import { TICKET_PATTERN } from './task-file.js';
import type { WorkflowConfirmationView } from './workflow-confirmation.js';
import { isActionId } from './workflow-decision-policy.js';
import { MAX_REASON } from './workflow-decision-records.js';
import { proposalLine } from './workflow-arbiter.js';

const decisionPayload = (word: string): unknown => (word === 'none' ? null : JSON.parse(word));

// Check the raw reason length in UTF-16 code units before redaction.
function decisionRefusal(request: string, head: string, action: string, payload: string, reason: string): string | undefined {
  if (!SHA256.test(request)) {
    return 'The request must be the full sha256 that sf decision list shows.';
  }
  if (head !== 'none' && !SHA256.test(head)) {
    return 'The head must be none or the full sha256 that sf decision list shows.';
  }
  if (!isActionId(action)) {
    return 'The action must be an action that sf decision list offers.';
  }
  let parsed: unknown;
  try {
    parsed = decisionPayload(payload);
  } catch { // Invalid JSON gets the payload error below.
    parsed = undefined;
  }
  if (parsed !== null && !Array.isArray(parsed)) {
    return 'The payload must be JSON: null, or the array the offer asks for.';
  }
  return reason.length > MAX_REASON ? `The reason must be at most ${MAX_REASON} characters.` : undefined;
}

// Selectors use <workspace>/<ticket>@<batch-id>, with a full lowercase SHA-256 ID.
export function parseSelector(selector: string): { workspace: string; ticket: string; batch: string } | undefined {
  const match = /^([^/@]+)\/([^/@]+)@([^/@]*)$/.exec(selector);
  if (match === null) {
    return undefined;
  }
  const [, workspace = '', ticket = '', batch = ''] = match;
  return WORKSPACE_NAME_PATTERN.test(workspace) && TICKET_PATTERN.test(ticket) && SHA256.test(batch) ? { workspace, ticket, batch } : undefined;
}

function decisionLines(result: Result): string[] {
  type Comment = { id: string; text: string; path: string | null; line: number | null };
  const decisions = (result.decisions ?? []) as Array<{ id: string; category: string; head: string | null; offers: unknown[]; comments?: Comment[]; rerun?: string }>;
  const { batches = [], manual_follow_up: manual = [] } = (result.confirmation ?? {}) as Partial<WorkflowConfirmationView>;
  const lines = [
    ...decisions.flatMap((entry) => [
      `request ${entry.id} ${entry.category} ${entry.head ?? 'none'} ${JSON.stringify(entry.offers)}`,
      ...(entry.comments ?? []).map((comment) => `comment ${comment.id} ${JSON.stringify({ text: comment.text, path: comment.path, line: comment.line })}`),
      ...(typeof entry.rerun === 'string' ? [entry.rerun] : []),
    ]),
    ...batches.flatMap((batch) => [
      `batch ${batch.selector} ${batch.kind} ${batch.disposition}`, ...batch.proposals.map((each) => proposalLine(each.request_id, each.head, each.action, each.payload as never, each.reason)),
    ]),
    ...manual.map((correction) => `Manual follow-up required: correction ${correction}`),
  ];
  return lines.length === 0 ? ['No pending decisions.'] : lines;
}

export const DECISION_COMMANDS = {
  decisionList: {
    name: 'decision list', args: ['<workspace>', '<ticket>'], openWhileUpdating: true,
    description: 'List the workflow job\'s pending decision requests: request <id> <category> <head> <offers-json>, each offer its action and the payload it takes, then a last review\'s comments in its order: comment <id> <json> (text, path, line), and a follow-up\'s rerun as the sf decision resolve command that answers it; then each frozen batch: batch <selector> <urgent|ordinary> <pending|yes|no|manual|stale> with the arbiter\'s proposals in it: proposal <id> <head> <action> <payload-json> <reason-json>; then each manual follow-up',
    run: async (s, [w = '', t = '']) => ({ decisions: await s.execution.listDecisions(w, t), confirmation: await s.execution.decisionConfirmation(w, t) }),
  },
  decisionResolve: {
    name: 'decision resolve', args: ['<workspace>', '<ticket>', '<request>', '<head>', '<action>', '<payload-json>', '<reason...>'],
    description: 'Answer a workflow decision request with one of its offered actions: <head> is the head sf decision list shows (none at first), <payload-json> is null (or none), the settlement array it asks for, or the comment ids it chooses, the reason at most 2,000 characters',
    refuse: ([, , request = '', head = '', action = '', payload = '', ...reason]) => decisionRefusal(request, head, action, payload, reason.join(' ')),
    // Resolving a single request requires local CLI authority.
    run: async (s, [w = '', t = '', request = '', head = '', action = '', payload = '', ...reason]) => {
      const answer = await s.execution.resolveDecision(w, t, { request, head: head === 'none' ? null : head, action, payload: decisionPayload(payload), reason: reason.join(' ') }, s.decisionAuthority);
      return { request_id: answer.request_id, resolution_id: answer.resolution_id };
    },
  },
  decide: {
    name: 'decide', args: ['<selector>', 'yes|no'],
    description: 'Answer a frozen batch of workflow proposals that sf decision list shows: <selector> is <workspace>/<ticket>@<batch-id>; yes approves every proposal in it, no leaves them all to manual resolution',
    refuse: ([selector = '']) => (parseSelector(selector) === undefined ? 'The selector must be <workspace>/<ticket>@<batch-id> as sf decision list shows it.' : undefined),
    run: async (s, [selector = '', answer = '']) => {
      const { workspace, ticket, batch } = parseSelector(selector)!;
      const receipt = await s.execution.confirmDecisionBatch(workspace, ticket, batch, answer as 'yes' | 'no', s.decisionAuthority);
      return { selector, answer: receipt.answer, answered_at: receipt.answered_at };
    },
  },
} satisfies Record<string, Command>;

const decided = (result: Result): Answer => ({ lines: [`batch ${String(result.selector)} ${String(result.answer)} ${String(result.answered_at)}`], failed: false });

export const DECISION_ANSWERS: ReadonlyArray<[Command, (result: Result) => Answer]> = [
  [DECISION_COMMANDS.decisionList, (result) => ({ lines: decisionLines(result), failed: false })],
  [DECISION_COMMANDS.decide, decided],
];
