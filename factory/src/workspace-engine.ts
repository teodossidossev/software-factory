// A workspace's engine: <state>/workspace-engines/<workspace>.json, a JSON object whose `mode` is
// `classic` or `workflow` (other keys are ignored). This module only reads it; a workspace without a
// usable file runs the classic engine.
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { stateDir } from './config.js';
import { WORKSPACE_NAME_PATTERN } from './registry.js';

export type WorkspaceEngine = 'classic' | 'workflow';
export const WORKSPACE_ENGINES_DIR = 'workspace-engines';

// The workspace's engine: classic for a name that fails WORKSPACE_NAME_PATTERN (before any file is
// touched), and for a state file that is missing, unreadable, not a regular file (a link included,
// at the file or at its folder), not JSON or not an object whose mode is classic or workflow.
export async function readWorkspaceEngine(workspace: string, root = stateDir()): Promise<WorkspaceEngine> {
  if (!WORKSPACE_NAME_PATTERN.test(workspace)) {
    return 'classic';
  }
  try {
    const dir = join(root, WORKSPACE_ENGINES_DIR);
    if (!(await lstat(dir)).isDirectory()) {
      return 'classic';
    }
    const handle = await open(join(dir, `${workspace}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) {
        return 'classic';
      }
      const data: unknown = JSON.parse(await handle.readFile('utf8'));
      const mode = typeof data === 'object' && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>).mode : undefined;
      return mode === 'workflow' ? 'workflow' : 'classic';
    } finally {
      await handle.close();
    }
  } catch { // missing, unreadable or not JSON: no usable state, so the classic engine
    return 'classic';
  }
}
