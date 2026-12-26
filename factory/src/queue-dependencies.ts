// Refresh cached merge state for queue dependencies.
import type { Setup } from './setup.js';
import type { TicketRef } from './task-file.js';

export interface DependencyLookup {
  setup: Pick<Setup, 'dependencyStates' | 'lastJobBase'>;
  fetchBase: (workspace: string, base: string) => Promise<unknown>;
}

// Share fetch results for each workspace and base within a pass.
// Any successful fetch for an open dependency triggers a fresh check of all refs.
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
    // A pushed job can appear as planned when its Task is archived.
    if (row.state !== 'pushed' && row.state !== 'planned') {
      continue;
    }
    const base = await lookup.setup.lastJobBase(row);
    if (base === undefined) {
      continue;
    }
    const key = `${row.workspace} ${base}`;
    if (!fetched.has(key)) {
      fetched.set(key, await lookup.fetchBase(row.workspace, base).then(() => true, () => false));
    }
    again ||= fetched.get(key) === true;
  }
  if (!again) {
    return false;
  }
  return (await lookup.setup.dependencyStates(refs, { fresh: true })).every((row) => row.state === 'merged');
}
