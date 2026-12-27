// A Task selects one of its workspace's own workflows or an installed template by its filename
// without .yaml (ADR 0006, Tasks).
// Scan the raw header to reject duplicates, continuations and alternate line breaks.
// The override byte limit covers everything after the colon through the end of the line.
// Parser errors omit supplied values.
import { parseFrontMatter } from './task-file.js';
import { type Diagnostic, WorkflowError } from './workflow.js';
import { ID_PATTERN } from './workflow-schema.js';

export const MAX_OVERRIDES = 32;
export const MAX_OVERRIDES_BYTES = 4096;
export const OVERRIDE_FIELDS = ['model', 'effort', 'executor', 'enabled', 'skills'] as const;
export type OverrideField = (typeof OVERRIDE_FIELDS)[number];
export const NO_SKILLS = '[]';

// Entry numbers in diagnostics start at one.
export type TaskOverride = { entry: number; step: string; field: OverrideField; value: string | boolean | string[] };

export type TaskWorkflow = {
  label: string;
  workflow: string | undefined;
  overrides: readonly TaskOverride[];
};

// Match across alternate line breaks so a malformed key line cannot pass for an omitted key.
const KEY_LINE = /^([A-Za-z_][A-Za-z0-9_-]*):(.*)$/s;
const KEYS: ReadonlySet<string> = new Set(['workflow', 'overrides']);
export const DESIGN_KEYS = ['plan_flags', 'prototype', 'principle_exceptions'] as const;
export type DesignKey = (typeof DESIGN_KEYS)[number];

function headerLines(content: string): string[] {
  const lines = content.split(/\r?\n/);
  const end = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  return end < 0 ? [] : lines.slice(1, end);
}

// parseFrontMatter only splits on LF and CRLF. Other readers can treat these as line breaks.
const OTHER_BREAK = new RegExp([0x0d, 0x2028, 0x2029].map((code) => String.fromCharCode(code)).join('|'));

// Raw is the first value with whitespace and comments intact, excluding the line ending.
export type RawKey = { raw: string; repeated: boolean; continued: boolean; broken: boolean };

// Mark keys with an alternate line break in their value or immediately before their name.
export function rawHeaderKeys(content: string, keys: ReadonlySet<string>): Map<string, RawKey> {
  const found = new Map<string, RawKey>();
  const add = (key: string, raw: string, broken: boolean): RawKey => {
    const seen = found.get(key);
    if (seen !== undefined) {
      seen.repeated = true;
      seen.broken ||= broken;
    }
    const entry = seen ?? { raw, repeated: false, continued: false, broken };
    found.set(key, entry);
    return entry;
  };
  let open: RawKey | undefined;
  for (const line of headerLines(content)) {
    const match = KEY_LINE.exec(line);
    if (match !== null) {
      open = keys.has(match[1]!) ? add(match[1]!, match[2]!, OTHER_BREAK.test(match[2]!)) : undefined;
    } else if (open !== undefined && line.trim() !== '' && !/^\s*#/.test(line)) {
      open.continued = true;
      open = undefined;
    }
    for (const part of line.split(OTHER_BREAK).slice(1)) {
      const key = KEY_LINE.exec(part)?.[1];
      if (key !== undefined && keys.has(key)) {
        add(key, part.slice(key.length + 1), true);
      }
    }
  }
  return found;
}

export function taskWorkflow(content: string, label = 'Task file'): TaskWorkflow {
  const problems: Diagnostic[] = [];
  const problem = (path: string, message: string): void => {
    problems.push({ file: label, path, message });
  };
  for (const [key, { raw, repeated, continued, broken }] of rawHeaderKeys(content, KEYS)) {
    if (repeated) {
      problem(key, 'The key is given more than once.');
    }
    if (key === 'overrides' && Buffer.byteLength(raw, 'utf8') > MAX_OVERRIDES_BYTES) {
      problem(key, `The overrides take at most ${MAX_OVERRIDES_BYTES} bytes.`);
    }
    if (continued || broken) {
      problem(key, 'The value must stay on one line.');
    }
  }
  if (problems.length > 0) {
    throw new WorkflowError(problems);
  }
  const fields = parseFrontMatter(content) ?? new Map<string, string>();
  const workflow = fields.get('workflow');
  if (workflow !== undefined && !ID_PATTERN.test(workflow)) {
    problem('workflow', `Must match ${ID_PATTERN.source}.`);
  }
  const overrides = parseOverrides(fields.get('overrides'), problem);
  if (problems.length > 0) {
    throw new WorkflowError(problems);
  }
  return { label, workflow, overrides };
}

// Override values are literal. A skills override replaces the entire ordered list.
function parseOverrides(value: string | undefined, problem: (path: string, message: string) => void): TaskOverride[] {
  if (value === undefined) {
    return [];
  }
  if (value === '') {
    problem('overrides', 'The overrides must not be blank.');
    return [];
  }
  const entries = value.split(',');
  if (entries.length > MAX_OVERRIDES) {
    problem('overrides', `At most ${MAX_OVERRIDES} entries are allowed.`);
    return [];
  }
  const overrides: TaskOverride[] = [];
  const assigned = new Set<string>();
  entries.forEach((raw, index) => {
    const entry = index + 1;
    const at = `overrides entry ${entry}`;
    const text = raw.trim();
    const colon = text.indexOf(':');
    const equals = text.indexOf('=', colon + 1);
    if (colon < 0 || equals < 0) {
      problem(at, 'Expected step-id:field=value.');
      return;
    }
    const step = text.slice(0, colon);
    const field = text.slice(colon + 1, equals);
    const literal = text.slice(equals + 1).trim();
    if (!ID_PATTERN.test(step)) {
      problem(at, `Step IDs must match ${ID_PATTERN.source}.`);
      return;
    }
    if (!(OVERRIDE_FIELDS as readonly string[]).includes(field)) {
      problem(at, `The field must be one of ${OVERRIDE_FIELDS.join(', ')}.`);
      return;
    }
    if (literal === '') {
      problem(at, 'The value must not be blank.');
      return;
    }
    if (assigned.has(`${step}:${field}`)) {
      problem(at, 'The step\'s field is already assigned.');
      return;
    }
    assigned.add(`${step}:${field}`);
    if (field === 'enabled' && literal !== 'true' && literal !== 'false') {
      problem(at, 'enabled takes true or false.');
      return;
    }
    if (field === 'executor' && !ID_PATTERN.test(literal)) {
      problem(at, `Executor names must match ${ID_PATTERN.source}.`);
      return;
    }
    const skills = field !== 'skills' ? [] : literal === NO_SKILLS ? [] : literal.split('+').map((part) => part.trim());
    if (skills.some((skill) => !ID_PATTERN.test(skill))) {
      problem(at, `Skill IDs must match ${ID_PATTERN.source}, joined by + (or ${NO_SKILLS} for none).`);
      return;
    }
    if (new Set(skills).size !== skills.length) {
      problem(at, 'Skills must be distinct.');
      return;
    }
    overrides.push({ entry, step, field: field as OverrideField, value: field === 'enabled' ? literal === 'true' : field === 'skills' ? skills : literal });
  });
  return overrides;
}
