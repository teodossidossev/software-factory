// Check the form of one workflow file before it is merged: a template, the settings files and a
// workspace's own files. Diagnostics name the field at its place and never echo input values.
import type { z } from 'zod';
import { OWN_FILE_PATH, OWN_FILES_LIST } from './own-files.js';
import type { Path, Problem } from './workflow-graph.js';
import { isContainer, type Json, ownWorded, sharedInsertProblems, valueAt } from './workflow-places.js';
import { ownDifferencesSchema, overlaySchema, TEMPLATE_ONLY_FIELDS, type Template } from './workflow-schema.js';
import { diagnostic, SHARED_BASE, type Source, WorkflowError } from './workflow-source.js';

type Issue = z.core.$ZodIssue;

export const isMapping = (value: unknown): value is { [key: string]: Json } => isContainer(value) && !Array.isArray(value);

function miss(issues: readonly Issue[], value: unknown): number {
  let count = 0;
  for (const issue of issues) {
    if (issue.code === 'unrecognized_keys' && issue.path.length === 0) {
      count += issue.keys.length;
    } else if (issue.path.length === 0 && (issue.code === 'invalid_type' || issue.code === 'invalid_value')) {
      count += 1;
    } else if (issue.path.length === 1 && issue.code === 'invalid_value') {
      count += 1;
    } else if (issue.code === 'invalid_type' && issue.path.length === 1 && isContainer(value) && !Object.hasOwn(value, issue.path[0] as PropertyKey)) {
      count += 1;
    }
  }
  return count;
}

const bare = (pattern: unknown): string => String(pattern).replace(/^\/|\/$/g, '');

// Build diagnostics without echoing input values.
export function issueProblems(issues: readonly Issue[], root: unknown, prefix: Path): Problem[] {
  const problems: Problem[] = [];
  for (const issue of issues) {
    const path: Path = [...prefix, ...(issue.path as (string | number)[])];
    if (issue.message === OWN_FILES_LIST || issue.message === OWN_FILE_PATH) {
      problems.push({ path, message: issue.message });
      continue;
    }
    switch (issue.code) {
      case 'unrecognized_keys':
        problems.push(...issue.keys.map((key) => ({ path: [...path, key], message: 'Unknown field.' })));
        break;
      case 'invalid_union': {
        if (issue.errors.length === 0) {
          problems.push({ path, message: 'Matches more than one form.' });
          break;
        }
        const value = valueAt(root, path);
        // Report errors for the form the input most resembles, so unrelated forms stay out.
        const options = issue.errors.map((option, index) => ({ option, index, miss: miss(option, value) }));
        options.sort((a, b) => a.miss - b.miss || a.option.length - b.option.length || a.index - b.index);
        problems.push(...issueProblems(options[0]!.option, root, path));
        break;
      }
      case 'invalid_key': {
        const pattern = issue.issues.find((inner) => inner.code === 'invalid_format' && 'pattern' in inner);
        problems.push({ path, message: pattern === undefined ? 'Invalid name.' : `Names must match ${bare((pattern as { pattern: string }).pattern)}.` });
        break;
      }
      case 'invalid_type': {
        const parent = valueAt(root, path.slice(0, -1));
        const missing = path.length > 0 && isContainer(parent) && !Array.isArray(parent) && !Object.hasOwn(parent, path.at(-1)!);
        problems.push({ path, message: missing ? 'Required field is missing.' : `Expected ${issue.expected}.` });
        break;
      }
      case 'invalid_value':
        problems.push({ path, message: `Expected ${issue.values.map((value) => JSON.stringify(value)).join(' or ')}.` });
        break;
      case 'invalid_format':
        problems.push({ path, message: 'pattern' in issue && issue.pattern !== undefined ? `Must match ${bare(issue.pattern)}.` : 'Invalid format.' });
        break;
      case 'too_small':
        problems.push({ path, message: issue.origin === 'string' ? 'Must not be empty.' : `Must be ${issue.inclusive === true ? 'at least' : 'greater than'} ${String(issue.minimum)}.` });
        break;
      case 'too_big':
        problems.push({ path, message: `Must be ${issue.inclusive === true ? 'at most' : 'less than'} ${String(issue.maximum)}${issue.origin === 'string' ? ' characters' : ''}.` });
        break;
      default:
        problems.push({ path, message: issue.message });
    }
  }
  return problems;
}

const templateOnly = (who: string) => (problem: Problem): Problem => {
  const field = problem.path.join('.');
  return TEMPLATE_ONLY_FIELDS.includes(field) ? { path: problem.path, message: `Template-only: ${who} cannot set ${field}.` } : problem;
};

// Explicitly refused fields replace schema errors at the same path or below it.
export function checkInput<T>(source: Source, schema: z.ZodType<T>, word: (problem: Problem) => Problem = (problem) => problem, refused: readonly Problem[] = [], shared?: unknown): T {
  const parsed = schema.safeParse(source.value);
  if (!parsed.success || refused.length > 0) {
    const inRefused = ({ path }: Problem): boolean => refused.some((field) => field.path.every((key, index) => path[index] === key));
    const problems = [...refused, ...issueProblems(parsed.error?.issues ?? [], source.value, []).filter((problem) => !inRefused(problem)).map((problem) => ownWorded(word(problem), source.value, shared))];
    const diagnostics = problems.map((problem) => diagnostic({ source, path: problem.path }, problem.message));
    throw new WorkflowError(diagnostics.sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0)));
  }
  return parsed.data;
}

export type Overlay = z.output<typeof overlaySchema>;

export const checkOverlay = (source: Source, shared: Source | undefined): Overlay => checkInput(source, overlaySchema, templateOnly('a workspace overlay'), [], shared?.value);

// Planning and landing stay with the workspace's settings, whichever workflow a Task runs.
type Stages = 'planning' | 'landing';
export const SET_IN_SETTINGS: Readonly<Record<Stages, string>> = { planning: 'Set planning in the workspace settings file.', landing: 'Set landing in the workspace settings file.' };

export function checkDifferences(source: Source, shared: Source | undefined): z.output<typeof ownDifferencesSchema> {
  const refused = (Object.keys(SET_IN_SETTINGS) as Stages[]).filter((field) => isMapping(source.value) && Object.hasOwn(source.value, field)).map((field) => ({ path: [field], message: SET_IN_SETTINGS[field] }));
  return checkInput(source, ownDifferencesSchema, undefined, refused, shared?.value);
}

// The section that holds this ID outside the job: a stage, or a step beside the plan check.
export function stagesWith({ planning, landing }: Pick<Template, Stages>, id: string): Stages | undefined {
  const named = (nodes: ReadonlyArray<{ id: string }> = []): boolean => nodes.some((node) => node.id === id);
  return named(planning?.stages) || named(planning?.steps) ? 'planning' : named(landing?.stages) ? 'landing' : undefined;
}

// The shared file leaves calibrated_budget, preview, run_on and post-merge messages to workspaces
// (ADR 0006, What each workspace turns on itself and Who gives it).
// Omit the action name from the run_on message so the page keeps shared action names private.
export function checkShared(source: Source, template?: Template): Overlay {
  const keysOf = (path: Path): string[] => {
    const value = valueAt(source.value, path);
    return isMapping(value) ? Object.keys(value) : [];
  };
  const own: Path[] = [
    ...keysOf(['steps']).map((id) => ['steps', id, 'preview']), ['limits', 'calibrated_budget'],
    ...keysOf(['bindings', 'actions']).map((name) => ['bindings', 'actions', name, 'settings', 'run_on']),
  ].filter((path) => {
    const parent = valueAt(source.value, path.slice(0, -1));
    return isMapping(parent) && Object.hasOwn(parent, path.at(-1)!);
  });
  const value = checkInput(source, overlaySchema, templateOnly('the shared settings file'), own.map((path) => ({ path, message: `Set per workspace: the shared settings file cannot set ${path.at(-1) === 'run_on' ? 'run_on' : path.join('.')}.` })));
  if (value.extends === SHARED_BASE) {
    throw new WorkflowError([diagnostic({ source, path: ['extends'] }, 'The shared settings file must extend a template.')]);
  }
  const outside = template === undefined ? [] : sharedInsertProblems(template, value.insert_after ?? [], value.bindings?.actions);
  if (outside.length > 0) {
    throw new WorkflowError(outside.map(({ path, message }) => diagnostic({ source, path }, message)));
  }
  return value;
}
