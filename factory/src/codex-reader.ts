// What the read-only Codex sessions of the plan check and of its steps share.
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexHome, type CodexOutcome, type CodexTask, type GateOptions, runCodex, strictSchema } from './gate.js';
import type { Workspace } from './registry.js';
import { gateWrapper, type PathDenials, pathDenials } from './sandbox-denials.js';
import { TASK_DIR } from './task-file.js';

// Keep this sentence in sync with the second line of checkPrompt.
export const CHECK_TOOLS_SENTENCE = 'Your tools are Read, Grep and Glob, inside this directory only; nothing else is available.';

export function codexToolsSentence(fields: string): string {
  return `You work read-only: you may run read-only commands inside this directory (\`rg\`, \`git log\`, \`git show\`, reading files); do not leave it, and do not read credentials (\`.env*\` files, keys, \`~/.ssh\`, \`~/.config\`). Answer with JSON matching the output schema: ${fields}.`;
}

// Replace only the tools line so quoted text elsewhere stays intact.
export function codexReaderPrompt(prompt: string, tools: string): string {
  const lines = prompt.split('\n');
  if (lines.length > 1) {
    lines[1] = lines[1]!.replace(CHECK_TOOLS_SENTENCE, tools);
  }
  return lines.join('\n');
}

function withoutMinLength(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map(withoutMinLength);
  }
  if (schema === null || typeof schema !== 'object') {
    return schema;
  }
  return Object.fromEntries(Object.entries(schema).filter(([key]) => key !== 'minLength').map(([key, value]) => [key, withoutMinLength(value)]));
}

// Omit minLength from the schema sent to Codex. The local parser of each reader still asks for it.
export function codexCheckSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return withoutMinLength(strictSchema(schema)) as Record<string, unknown>;
}

export function runCodexReader<T>(prompt: string, options: GateOptions, task: CodexTask<T>): Promise<CodexOutcome<T>> {
  return runCodex(prompt, options, { ...task, schema: codexCheckSchema(task.schema) });
}

export function withTaskFolderHidden(denials: PathDenials, ...checkouts: string[]): PathDenials {
  return { ...denials, sandbox: { ...denials.sandbox, denyRead: [...denials.sandbox.denyRead, ...checkouts.map((checkout) => join(checkout, TASK_DIR))] } };
}

export interface ReadOnlyWrapperRun {
  workspace: Pick<Workspace, 'name' | 'workCheckout'>;
  root: string;
  dir: string;
  images: readonly string[];
  codexPath: string;
  stateDir: string;
  worktreeRoot: string;
  configDir: string;
}

// Hide both checkouts' Task folders so Codex cannot read unrelated plans.
// Mount the supplied image copies read-only. Errors building the path denials propagate.
export async function readOnlyCodexWrapper(run: ReadOnlyWrapperRun): Promise<string[]> {
  const denials = await pathDenials({
    session: 'job', workspace: run.workspace.name, checkout: run.workspace.workCheckout, worktree: run.root,
    stateDir: run.stateDir, worktreeRoot: run.worktreeRoot, configDir: run.configDir,
  });
  return gateWrapper(withTaskFolderHidden(denials, run.workspace.workCheckout, run.root), {
    worktree: run.root, codexPath: run.codexPath, codexHome: codexHome(), iterationDir: run.dir, images: run.images, tmp: tmpdir(),
  });
}
