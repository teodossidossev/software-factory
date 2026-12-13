// The run queue's merged check of the tickets a queued ticket waits for (src/queue.ts).
import type { Setup } from './setup.js';
import type { TicketRef } from './task-file.js';

export interface DependencyLookup {
  setup: Pick<Setup, 'dependencyStates' | 'lastJobBase'>;
  fetchBase: (workspace: string, base: string) => Promise<unknown>;
}

// Whether every ticket of refs is merged. When one is not, its workspace's base
// is fetched (once per workspace and base in a pass: fetched) and the states asked again past the
// merged check's cache whenever a base of theirs was fetched in this pass; a failed fetch leaves
// them as they were.
export async function dependenciesMerged(lookup: DependencyLookup, refs: TicketRef[], fetched: Map<string, boolean>): Promise<boolean> {
  if (refs.length === 0) {
    return true;
  }
  const states = await lookup.setup.dependencyStates(refs, { fresh: false });
  const open = states.filter((row) => row.state !== 'merged');
  if (open.length === 0) {
    return true;
  }
  let again = false;
  for (const row of open) {
    // Only a ticket whose last job was pushed can turn merged (pushed, or planned with an archived
    // Task file); running and missing cannot, nor planned without a job (no base).
    if (row.state !== 'pushed' && row.state !== 'planned') {
      continue;
    }
    const base = await lookup.setup.lastJobBase(row);
    if (base === undefined) {
      continue;
    }
    const key = `${row.workspace} ${base}`;
    if (!fetched.has(key)) {
      // Offline or refused: the states stay as they are.
      fetched.set(key, await lookup.fetchBase(row.workspace, base).then(() => true, () => false));
    }
    again ||= fetched.get(key) === true;
  }
  if (!again) {
    return false;
  }
  return (await lookup.setup.dependencyStates(refs, { fresh: true })).every((row) => row.state === 'merged');
}
