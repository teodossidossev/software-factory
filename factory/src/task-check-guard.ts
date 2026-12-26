// The Task check guards direct reads and replaces unsafe links before a search
// can follow them.
import { readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { inTmpRoot, TMP_REFUSAL } from './host-tmp.js';
import { absoluteRule } from './sandbox-denials.js';
import { TASK_DIR } from './task-file.js';

// These read denials back up the PreToolUse hook.
export function checkDeniedRules(checkout: string, stateDir: string, configDir: string): string[] {
  return [join(checkout, TASK_DIR), stateDir, configDir].map((dir) => `Read(${absoluteRule(dir)}/**)`);
}

const GLOB_CHARS = /[*?[\]{}]/;

// Resolve symlinks in existing parents even when the final path does not exist.
async function realTarget(path: string): Promise<string> {
  const rest: string[] = [];
  let existing = path;
  for (;;) {
    try {
      return join(await realpath(existing), ...rest);
    } catch { // this ancestor does not resolve: its parent is tried
      const parent = dirname(existing);
      if (parent === existing) {
        return path;
      }
      rest.unshift(relative(parent, existing));
      existing = parent;
    }
  }
}

// Grep accepts file_path too. Check every supplied path key.
const PATH_KEYS = ['file_path', 'path', 'notebook_path'];

// Refuse paths the tool could trim or expand differently from the guard.
const unresolvable = (value: string): boolean => value !== value.trim() || value.startsWith('~');

// Bound the inputs before expanding braces.
const MAX_ALTERNATIVES = 64;
const MAX_BRACE_GROUPS = 16;
const MAX_VALUE_CHARS = 4096;

// Undefined means the guard cannot safely expand the pattern.
export function braceAlternatives(pattern: string): string[] | undefined {
  if (pattern.length > MAX_VALUE_CHARS || pattern.split('{').length - 1 > MAX_BRACE_GROUPS || pattern.includes('\\') || pattern.includes('|') || /[@!+*?]\(/.test(pattern)) {
    return undefined;
  }
  const open = pattern.indexOf('{');
  if (open < 0) {
    return pattern.includes('}') ? undefined : [pattern];
  }
  if (pattern.slice(0, open).includes('}')) {
    return undefined;
  }
  let depth = 0;
  let start = open + 1;
  const parts: string[] = [];
  for (let index = open; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '{') {
      depth += 1;
    } else if (char === '}' && (depth -= 1) === 0) {
      parts.push(pattern.slice(start, index));
      const result: string[] = [];
      for (const part of parts) {
        const expanded = braceAlternatives(`${pattern.slice(0, open)}${part}${pattern.slice(index + 1)}`);
        if (expanded === undefined || result.push(...expanded) > MAX_ALTERNATIVES) {
          return undefined;
        }
      }
      return result;
    } else if (char === ',' && depth === 1) {
      parts.push(pattern.slice(start, index));
      start = index + 1;
    }
  }
  return undefined;
}

// For each Glob alternative, check the path up to its first wildcard segment.
// Grep's glob filters its base. Undefined means the call must be refused.
function toolTargets(tool: string, input: Record<string, unknown>): string[] | undefined {
  if (tool !== 'Read' && tool !== 'Grep' && tool !== 'Glob') {
    return undefined;
  }
  const values = (keys: string[]): Array<string | undefined> => keys.filter((key) => input[key] !== undefined).map((key) => (typeof input[key] === 'string' ? input[key] as string : undefined));
  const paths = values(PATH_KEYS);
  const patterns = values(tool === 'Glob' ? ['pattern'] : tool === 'Grep' ? ['glob'] : []);
  if ([...paths, ...patterns].some((value) => value === undefined || value.length > MAX_VALUE_CHARS || unresolvable(value))) {
    return undefined;
  }
  const given = (paths as string[]).filter((path) => path !== '');
  if (tool === 'Read' && given.length === 0) {
    return undefined;
  }
  const bases = given.length > 0 ? given : ['.'];
  const targets = [...bases];
  for (const pattern of patterns as string[]) {
    const alternatives = braceAlternatives(pattern);
    if (alternatives === undefined) {
      return undefined;
    }
    for (const alternative of alternatives) {
      const segments = alternative.split('/');
      if (unresolvable(alternative) || segments.includes('..') || (tool === 'Grep' && isAbsolute(alternative))) {
        return undefined;
      }
      if (tool === 'Glob') {
        const first = segments.findIndex((segment) => GLOB_CHARS.test(segment));
        const fixed = (first < 0 ? segments : segments.slice(0, first)).join('/');
        targets.push(...(isAbsolute(alternative) ? [fixed || '/'] : bases.map((base) => join(base, fixed))));
      }
    }
  }
  return targets;
}

// Only this exact tool name bypasses path checks. It carries the SDK's answer.
const STRUCTURED_OUTPUT_TOOL = 'StructuredOutput';

// Pass the worktree's real path as root. Undefined allows the call.
// Return a refusal on error because Claude Code can let a call through if its hook throws.
export async function guardReason(root: string, tool: string, input: unknown, temporary: readonly string[] = []): Promise<string | undefined> {
  if (tool === STRUCTURED_OUTPUT_TOOL) {
    return undefined;
  }
  try {
    return await checkedReason(root, tool, input, temporary);
  } catch { // path check failed: refuse the call
    return `The Task check could not check this ${tool} call; it is refused.`;
  }
}

async function checkedReason(root: string, tool: string, input: unknown, temporary: readonly string[]): Promise<string | undefined> {
  const targets = typeof input === 'object' && input !== null ? toolTargets(tool, input as Record<string, unknown>) : undefined;
  if (targets === undefined) {
    return `The Task check reads the repository with Read, Grep and Glob only, inside ${root}, by plain paths (no ~, no surrounding spaces); this ${tool} call is refused.`;
  }
  for (const target of targets) {
    const real = await realTarget(resolve(root, target));
    const inside = relative(root, real);
    if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside) || inside.split(sep)[0] === TASK_DIR) {
      return `The Task check may read only the repository checkout ${root}; ${target} ${inTmpRoot(real, temporary) ? `is in a temporary root: ${TMP_REFUSAL}` : 'is outside it'}.`;
    }
  }
  return undefined;
}

export function guardHooks(root: string, temporary: readonly string[] = []): { PreToolUse: Array<{ hooks: HookCallback[] }> } {
  const guard: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse') {
      return {};
    }
    const reason = await guardReason(root, input.tool_name, input.tool_input, temporary).catch(() => 'The Task check could not check this call; it is refused.');
    return reason === undefined ? {} : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  };
  return { PreToolUse: [{ hooks: [guard] }] };
}

export const OUTSIDE_LINK_NOTE = 'A symbolic link out of the repository checkout; the Task check does not follow it.\n';

// Replace broken links and links to paths outside root or into its Task folder
// so searches cannot follow them. Leave .git directories alone.
export async function cutOutsideLinks(root: string): Promise<string[]> {
  const cut: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== '.git') {
        await walk(path);
      } else if (entry.isSymbolicLink()) {
        const target = await realpath(path).catch(() => undefined);
        const inside = target === undefined ? '..' : relative(root, target);
        if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside) || inside.split(sep)[0] === TASK_DIR) {
          await unlink(path);
          await writeFile(path, OUTSIDE_LINK_NOTE, { flag: 'wx' });
          cut.push(relative(root, path));
        }
      }
    }
  };
  await walk(root);
  return cut;
}
