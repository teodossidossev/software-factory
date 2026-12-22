// What a Task file asks of its workflow: `workflow:` (an installed template, by its file's name
// without .yaml) and `overrides:` (bounded changes to the effective workflow's steps). Both are read
// from the front matter as parseFrontMatter reads every key (a trailing comment and one pair of
// surrounding quotes dropped); the raw header is scanned as well, so that either key given twice,
// continued on a following line as YAML would continue it, or on a line holding a lone carriage
// return, U+2028 or U+2029 (or starting after one), is refused rather than half read.
//
// overrides: up to MAX_OVERRIDES comma-separated `step-id:field=value` entries on one line, whose
// raw text after `overrides:` (spaces, quotes and a comment included, the line ending not) takes at
// most MAX_OVERRIDES_BYTES bytes of UTF-8. A field is model, effort, executor, enabled or skills; a
// value is taken literally, never substituted; enabled takes exactly true or false; skills takes
// skill IDs joined by + (implement:skills=implement+tdd), in the order they are followed, each once,
// or [] for none, and replaces the step's list whole. A blank overrides (an only comment included)
// is refused. Whether a skill ID is registered is src/workflow-skills.ts's check, on a workflow
// claim and in sf workflow validate. Which steps exist, which
// executors are declared and what each step accepts is src/workflow.ts's check, against the
// workflow the Task's overrides apply to. No diagnostic quotes a supplied value.
import { parseFrontMatter } from './task-file.js';
import { type Diagnostic, WorkflowError } from './workflow.js';
import { ID_PATTERN } from './workflow-schema.js';

export const MAX_OVERRIDES = 32;
export const MAX_OVERRIDES_BYTES = 4096;
export const OVERRIDE_FIELDS = ['model', 'effort', 'executor', 'enabled', 'skills'] as const;
export type OverrideField = (typeof OVERRIDE_FIELDS)[number];
// The value of skills that clears the step's list.
export const NO_SKILLS = '[]';

// One entry of overrides: its one-based place on the line, the step, the field and its value
// (a boolean for enabled, the ordered skill IDs for skills, the literal text otherwise).
export type TaskOverride = { entry: number; step: string; field: OverrideField; value: string | boolean | string[] };

export type TaskWorkflow = {
  // The Task file's name in diagnostics.
  label: string;
  // The template the Task selects; undefined without the key.
  workflow: string | undefined;
  overrides: readonly TaskOverride[];
};

// A key's line, its value whatever characters it holds (a carriage return, U+2028 or U+2029 included: s), so that a key
// parseFrontMatter skips for one of them is still found here, never read as absent.
const KEY_LINE = /^([A-Za-z_][A-Za-z0-9_-]*):(.*)$/s;
const KEYS: ReadonlySet<string> = new Set(['workflow', 'overrides']);
// The design claim's keys (src/workflow-principles.ts), scanned as workflow and overrides are.
export const DESIGN_KEYS = ['plan_flags', 'prototype', 'principle_exceptions'] as const;
export type DesignKey = (typeof DESIGN_KEYS)[number];

// The front matter's raw lines, as parseFrontMatter finds them; [] without a front matter.
function headerLines(content: string): string[] {
  const lines = content.split(/\r?\n/);
  const end = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  return end < 0 ? [] : lines.slice(1, end);
}

// The characters other readers take as a line's end but parseFrontMatter does not (it splits on LF and CRLF only, and
// skips a line that holds one): a lone carriage return, U+2028 and U+2029.
const OTHER_BREAK = new RegExp([0x0d, 0x2028, 0x2029].map((code) => String.fromCharCode(code)).join('|'));

// One key of the raw header: its text after the colon on its first line (the line ending not),
// whether it is given more than once, whether a following line continues it as YAML would, and
// whether its line holds another line break (OTHER_BREAK) or it starts after one.
export type RawKey = { raw: string; repeated: boolean; continued: boolean; broken: boolean };

// The raw header's lines of keys: each one found, in the order first given. A key that starts after another line break
// within a line is found too, broken, as is one whose own line holds one.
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

// The Task's workflow and overrides, checked for their form; a WorkflowError carries the
// diagnostics, each naming label and the key or the one-based entry at fault.
export function taskWorkflow(content: string, label = 'Task file'): TaskWorkflow {
  const problems: Diagnostic[] = [];
  const problem = (path: string, message: string): void => {
    problems.push({ file: label, path, message });
  };
  // The raw header: each key once, never continued nor broken, the raw overrides within its byte limit.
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

// The entries of an overrides value; none without the key, a blank value refused.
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
