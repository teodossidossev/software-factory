// What a Task's dependencies still wait for. The queue's look refreshes cached merge states.
import { FactoryError } from './errors.js';
import type { DependencyRow, DependencyState, Setup } from './setup.js';
import { fulfilsLandsAfter } from './setup-dependencies.js';
import { landsAfter, parseFrontMatter, type TicketRef } from './task-file.js';

// A lands_after ticket is open at the last check before a claim or a merge.
export const LANDS_AFTER_OPEN = 'lands_after_open';

export interface DependencyLookup {
  setup: Pick<Setup, 'dependencyStates' | 'lastJobBase'>;
  fetchBase: (workspace: string, base: string) => Promise<unknown>;
}

// For a caller that needs the change of every ref.
export function dependenciesMerged(lookup: DependencyLookup, refs: TicketRef[], fetched: Map<string, boolean>): Promise<boolean> {
  return everyState(lookup, refs, fetched, (state) => state === 'merged');
}

// For the tickets of lands_after, which only have to come first.
export function landsAfterFulfilled(lookup: DependencyLookup, refs: TicketRef[], fetched: Map<string, boolean>): Promise<boolean> {
  return everyState(lookup, refs, fetched, fulfilsLandsAfter);
}

// The tickets of the Task text's lands_after that are open, from fresh states and without a fetch.
export async function openLandsAfter(setup: Pick<Setup, 'dependencyStates'>, task: string, workspace: string): Promise<DependencyRow[]> {
  const refs = landsAfter(parseFrontMatter(task) ?? new Map<string, string>(), workspace);
  return refs.length === 0 ? [] : (await setup.dependencyStates(refs, { fresh: true })).filter((row) => !fulfilsLandsAfter(row.state));
}

// Call under the operation lock, which every start of a job takes: a ticket that was done at an
// earlier look can have started again since.
export async function checkLandsAfter(setup: Pick<Setup, 'dependencyStates'>, task: string, workspace: string): Promise<void> {
  const open = await openLandsAfter(setup, task, workspace);
  if (open.length > 0) {
    throw new FactoryError(LANDS_AFTER_OPEN, `Still open in lands_after: ${open.map((row) => `${row.workspace}/${row.ticket}`).join(', ')}.`);
  }
}

// Share fetch results for each workspace and base within a pass.
// Any successful fetch for an open dependency triggers a fresh check of all refs.
async function everyState(lookup: DependencyLookup, refs: TicketRef[], fetched: Map<string, boolean>, done: (state: DependencyState) => boolean): Promise<boolean> {
  if (refs.length === 0) {
    return true;
  }
  const states = await lookup.setup.dependencyStates(refs, { fresh: false });
  const open = states.filter((row) => !done(row.state));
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
  return (await lookup.setup.dependencyStates(refs, { fresh: true })).every((row) => done(row.state));
}
