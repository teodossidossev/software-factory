// What sf smoke reads of its job's sessions, as pure functions over the text of the job's
// events.jsonl and a stored review or gate result: the Implementer's messages (implementerMessages),
// the tools it was offered (initToolsProblem), and whether the Implementer and the reviewers used
// the skills of their steps' lists (implementerSkillProblem, reviewerSkillProblem). Each check answers why
// it fails, or undefined. live-smoke.ts imports this module, never the other way round.
import { IMPLEMENTER_TOOLS } from './rules.js';
import { TASK_DIR } from './task-file.js';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// The records of a job's events.jsonl text, in order; undefined stands for a line that is not a JSON
// object. Empty lines are left out.
function eventRecords(events: string): Array<Record<string, unknown> | undefined> {
  return events.split('\n').filter((line) => line.trim() !== '').map((line) => {
    try {
      const record: unknown = JSON.parse(line);
      return isObject(record) ? record : undefined;
    } catch { // not a JSON line: undefined stands for it
      return undefined;
    }
  });
}

// The Implementer's SDK messages of a job's events.jsonl text, in order: a reviewer's are records with
// a type; a line that is not JSON is skipped.
export type EventMessage = { type?: unknown; subtype?: unknown; tools?: unknown; parent_tool_use_id?: unknown; message?: { content?: unknown } };

export function implementerMessages(events: string): EventMessage[] {
  return eventRecords(events).flatMap((record) => (record !== undefined && record.type === undefined && isObject(record.message) ? [record.message as EventMessage] : []));
}

// Why the Implementer's tools are wrong, from the job's events.jsonl text: an init message that
// lists a tool outside IMPLEMENTER_TOOLS (a web tool, an MCP tool, any other), or no init message
// at all; undefined when every init lists only allowed tools.
export function initToolsProblem(events: string): string | undefined {
  const inits = implementerMessages(events).filter((message) => message.type === 'system' && message.subtype === 'init');
  if (inits.length === 0) {
    return 'the Implementer\'s events have no init message';
  }
  const listed = [...new Set(inits.flatMap((message) => (Array.isArray(message.tools) ? message.tools : []).filter((tool) => !IMPLEMENTER_TOOLS.includes(tool as string)).map(String)))];
  return listed.length === 0 ? undefined : `the Implementer was offered ${listed.join(', ')}`;
}

// The steps whose skills the smoke checks, by the name a failure gives the agent.
const CHECKED_STEPS = { implement: 'the Implementer', claude_review: 'the Claude review', codex_gate: 'the Codex gate' } as const;
type CheckedStep = keyof typeof CHECKED_STEPS;

// Whether a skill counts for a step: the job's skills event has it in the step's list and has a copy of
// it (its versions). A step that the event names no list of has no skill. A string is why the event
// cannot say: there is none, or it does not parse (no steps, a checked step whose list is no list of
// names, versions that is no object).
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

// Why the Implementer's turn is wrong: the job's skills are not known, or implement counts for its
// implement step and the log's first prompt does not begin with /implement and the ticket's Task file.
// Only the Implementer's prompts are in the log. A line before it that does not parse may be the
// first prompt, so it fails the check: a later prompt does not stand in for it.
export function implementerSkillProblem(events: string, ticket: string): string | undefined {
  const counts = skillCounts(events, 'implement', 'implement');
  if (typeof counts === 'string') {
    return counts;
  }
  const first = eventRecords(events).find((record) => record === undefined || (record.type === undefined && record.prompt !== undefined));
  const used = typeof first?.prompt === 'string' && first.prompt.startsWith(`/implement ${TASK_DIR}/${ticket}.md`);
  return !counts || used ? undefined : notUsed('implement', 'implement');
}

// Why a reviewer's stored result (review.json, gate.json) is wrong: the job's skills are not known, or
// code-review counts for the reviewer's step and the result's review_method does not name the skill's file and
// its SHA-256 ('none': the review ran without the method; absent: nothing says it ran with it).
export function reviewerSkillProblem(events: string, step: Exclude<CheckedStep, 'implement'>, result: { review_method?: unknown }): string | undefined {
  const counts = skillCounts(events, step, 'code-review');
  if (typeof counts === 'string') {
    return counts;
  }
  const method = result.review_method;
  const used = isObject(method) && typeof method.path === 'string' && typeof method.sha256 === 'string';
  return !counts || used ? undefined : notUsed(step, 'code-review');
}
