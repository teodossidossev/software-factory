// Check smoke job sessions from events.jsonl and stored review results.
import { IMPLEMENTER_TOOLS } from './rules.js';
import { TASK_DIR } from './task-file.js';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// Keep malformed nonblank lines so a later prompt cannot stand in for a broken first prompt.
function eventRecords(events: string): Array<Record<string, unknown> | undefined> {
  return events.split('\n').filter((line) => line.trim() !== '').map((line) => {
    try {
      const record: unknown = JSON.parse(line);
      return isObject(record) ? record : undefined;
    } catch { // Invalid JSON stays in sequence as undefined.
      return undefined;
    }
  });
}

export type EventMessage = { type?: unknown; subtype?: unknown; tools?: unknown; parent_tool_use_id?: unknown; message?: { content?: unknown } };

export function implementerMessages(events: string): EventMessage[] {
  return eventRecords(events).flatMap((record) => (record !== undefined && record.type === undefined && isObject(record.message) ? [record.message as EventMessage] : []));
}

export function initToolsProblem(events: string): string | undefined {
  const inits = implementerMessages(events).filter((message) => message.type === 'system' && message.subtype === 'init');
  if (inits.length === 0) {
    return 'the Implementer\'s events have no init message';
  }
  const listed = [...new Set(inits.flatMap((message) => (Array.isArray(message.tools) ? message.tools : []).filter((tool) => !IMPLEMENTER_TOOLS.includes(tool as string)).map(String)))];
  return listed.length === 0 ? undefined : `the Implementer was offered ${listed.join(', ')}`;
}

const CHECKED_STEPS = { implement: 'the Implementer', claude_review: 'the Claude review', codex_gate: 'the Codex gate' } as const;
type CheckedStep = keyof typeof CHECKED_STEPS;

// A skill counts only if its step list and versions both name it.
// A string reports a missing or unusable skill record.
function skillCounts(events: string, step: CheckedStep, skill: string): boolean | string {
  const event = eventRecords(events).find((record) => record?.type === 'skills');
  if (event === undefined) {
    return 'the job has no record of its skills';
  }
  const { steps, versions } = event;
  const isList = (list: unknown): list is string[] => Array.isArray(list) && list.every((name) => typeof name === 'string');
  if (!isObject(versions) || !isObject(steps) || !Object.keys(CHECKED_STEPS).every((name) => !Object.hasOwn(steps, name) || isList(steps[name]))) {
    return 'the job\'s record of its skills does not parse';
  }
  return Object.hasOwn(steps, step) && (steps[step] as string[]).includes(skill) && Object.hasOwn(versions, skill);
}

const notUsed = (step: CheckedStep, skill: string): string => `${CHECKED_STEPS[step]} did not use its skill ${skill}`;

// If /implement is required, a malformed line that could be the first prompt fails the check.
export function implementerSkillProblem(events: string, ticket: string): string | undefined {
  const counts = skillCounts(events, 'implement', 'implement');
  if (typeof counts === 'string') {
    return counts;
  }
  const first = eventRecords(events).find((record) => record === undefined || (record.type === undefined && record.prompt !== undefined));
  const used = typeof first?.prompt === 'string' && first.prompt.startsWith(`/implement ${TASK_DIR}/${ticket}.md`);
  return !counts || used ? undefined : notUsed('implement', 'implement');
}

// The smoke check looks for path and sha256 strings in the stored review method.
export function reviewerSkillProblem(events: string, step: Exclude<CheckedStep, 'implement'>, result: { review_method?: unknown }): string | undefined {
  const counts = skillCounts(events, step, 'code-review');
  if (typeof counts === 'string') {
    return counts;
  }
  const method = result.review_method;
  const used = isObject(method) && typeof method.path === 'string' && typeof method.sha256 === 'string';
  return !counts || used ? undefined : notUsed(step, 'code-review');
}
