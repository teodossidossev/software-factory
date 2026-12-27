// Group the dashboard's split Tasks by workspace and part_of.
import { sitsOnPart } from './builds-on.js';
import { type Job, TERMINAL_STATES } from './jobs.js';
import type { DependencyRow, DependencyState } from './setup.js';
import { taskSlice, type TicketRef } from './task-file.js';

export const CHAIN_STATES = ['merged', 'submitted', 'ready', 'on_part', 'stopped', 'working', 'completed', 'planned'] as const;
export type ChainState = (typeof CHAIN_STATES)[number];
export interface ChainPart { ticket: string; n: number; base: string; state: ChainState }
export interface ChainRow { workspace: string; ticket: string; count: number; parts: ChainPart[] }
export interface ChainFile { name: string; ticket: string; fields: Map<string, string>; job: Job | undefined; archived: boolean }

const RULE_STATES: Record<DependencyState, ChainState> = { merged: 'merged', pushed: 'submitted', running: 'working', completed: 'completed', planned: 'planned', missing: 'planned' };

function liveState(job: Job): ChainState {
  switch (job.state) {
    case 'ready_for_human_review':
    case 'handed_over':
      return sitsOnPart(job) ? 'on_part' : 'ready';
    case 'needs_human':
    case 'paused':
      return 'stopped';
    default:
      return 'working';
  }
}

// Keep a chain on the dashboard while its parent or any part has an active Task file.
// Batch dependency lookups for parts without a live job.
export async function chainRows(files: ChainFile[], states: (refs: TicketRef[]) => Promise<DependencyRow[]>): Promise<ChainRow[]> {
  const key = (workspace: string, ticket: string): string => `${workspace}/${ticket}`;
  const active = new Set(files.filter((file) => !file.archived).map((file) => key(file.name, file.ticket)));
  const groups = new Map<string, { workspace: string; ticket: string; parts: Array<{ file: ChainFile; n: number; of: number }> }>();
  for (const file of files) {
    const { part_of: partOf, slice } = taskSlice(file.fields);
    if ((file.archived && active.has(key(file.name, file.ticket))) || partOf === undefined || slice === undefined) {
      continue;
    }
    const group = groups.get(key(file.name, partOf)) ?? { workspace: file.name, ticket: partOf, parts: [] };
    group.parts.push({ file, n: slice.n, of: slice.of });
    groups.set(key(file.name, partOf), group);
  }
  const kept = [...groups.values()].filter((group) => active.has(key(group.workspace, group.ticket)) || group.parts.some(({ file }) => !file.archived));
  const live = (job: Job | undefined): job is Job => job !== undefined && !TERMINAL_STATES.includes(job.state);
  const refs = kept.flatMap((group) => group.parts.filter(({ file }) => !live(file.job)).map(({ file }) => ({ workspace: file.name, ticket: file.ticket })));
  const rule = new Map((refs.length > 0 ? await states(refs) : []).map((row) => [key(row.workspace, row.ticket), RULE_STATES[row.state]]));
  const rows = kept.map(({ workspace, ticket, parts }): ChainRow => ({
    workspace,
    ticket,
    count: Math.max(...parts.map(({ of }) => of)),
    parts: [...parts].sort((a, b) => a.n - b.n || compare(a.file.ticket, b.file.ticket)).map(({ file, n }) => ({
      ticket: file.ticket, n, base: file.fields.get('base') ?? '',
      state: live(file.job) ? liveState(file.job) : rule.get(key(file.name, file.ticket)) ?? 'planned',
    })),
  }));
  return rows.sort((a, b) => compare(a.workspace, b.workspace) || compare(a.ticket, b.ticket));
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
