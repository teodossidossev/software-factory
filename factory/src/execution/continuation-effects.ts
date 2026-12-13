// The effects a workflow continuation's classic handler leaves for the Implementer, each found again
// by the continuation's key (src/execution/workflow-dispatch-adapters.ts's repairEffects and
// pickUpContinuations): the Fix section it appends (its marker line, fix_added with the key) and the
// Say it hands on (its delivery evidence, runner.ts's sayMarker).
import { createHash } from 'node:crypto';
import type { FixStage } from '../fix-history.js';
import { type Job, now } from '../jobs.js';
import type { Workspace } from '../registry.js';
import { sayMarker, sayScope } from '../runner.js';
import { readTask } from '../task-file.js';
import { TicketHistory } from '../ticket-history.js';
import type { ContinuationRecord } from '../workflow-checkpoint-schema.js';
import { hasEvent } from './review-result-hooks.js';
import { continuationScope } from './workflow-dispatch.js';
import type { WorkflowPorts } from './workflow-dispatch-recovery.js';

// The line a continuation's Fix section carries under its heading: the continuation's key.
export const fixMarker = (continuation: string): string => `<!-- continuation: ${continuation} -->`;

// Whether the Task file holds the Fix section a continuation appended (its marker); false outside one.
export async function hasContinuationFix(workspace: Workspace, ticket: string, continuation: string | undefined): Promise<boolean> {
  return continuation !== undefined && (await readTask(workspace, ticket)).split('\n').includes(fixMarker(continuation));
}

// The content and record of a Fix appended at iteration fix (task-file.ts's FixRequest). Run as a
// continuation's adapter (continuationScope: the Simplify edge's Fix), the content carries its key
// under the heading and fix_added carries it too; a replay takes the saved Fix as it is (appendFix)
// and records fix_added only when none carries the key yet (record absent then).
export async function keyedFix(history: TicketHistory, workspaceName: string, ticket: string, fix: number, content: string):
  Promise<{ content: string; record?: (sha256: string, saved: FixStage) => Promise<unknown> }> {
  const continuation = continuationScope.getStore();
  const keyed = continuation === undefined ? {} : { continuation };
  const recorded = continuation !== undefined && (await history.read(workspaceName, ticket)).some((event) => event.kind === 'fix_added' && event.continuation === continuation);
  return {
    content: continuation === undefined ? content : `${fixMarker(continuation)}\n\n${content}`,
    ...(recorded ? {} : { record: (sha256: string, saved: FixStage) => history.append(workspaceName, ticket, { kind: 'fix_added', by: saved.by, sha256, fix, ...keyed }) }),
  };
}

// The keyed effects a continuation's handler made, checked by its key in the handler's order, each
// missing one made now when repair is set (its record found by the key, its event or history record
// added from it); true when none is missing (any longer: repaired). A waiver (gate-override.json) or a Skip (simplify.json)
// carrying the key without its event; the Fix section carrying the key (its marker) without its
// fix_added or its simplify_chosen event. Effects of no record carrying the key are not this
// continuation's: nothing to check.
export async function repairEffects(ports: WorkflowPorts, job: Job, key: string, record: ContinuationRecord, repair: boolean): Promise<boolean> {
  const { jobs } = ports.store;
  const missing: Array<() => Promise<void>> = [];
  const event = async (type: string, fields: Record<string, unknown>): Promise<void> => {
    if (!(await hasEvent(jobs, job, type, key))) {
      missing.push(() => jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type, ...fields, continuation: key } as never));
    }
  };
  const override = await jobs.readGateOverride(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  if (override?.continuation === key) {
    await event('gate_overridden', { code: override.code, unapplied: Array.isArray(override.unapplied) ? override.unapplied.length : 0 });
  }
  const simplify = await jobs.readSimplify(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  const suggestions = simplify !== undefined && 'suggestions' in simplify ? simplify.suggestions.length : 0;
  if (simplify !== undefined && 'suggestions' in simplify && simplify.continuation === key) {
    await event('simplify_chosen', { choice: 'skip', suggestions });
  }
  if (record.action === 'simplify') {
    const workspace = await ports.settings.resolve?.(job.workspace).catch(() => undefined);
    const text = workspace === undefined ? undefined : await readTask(workspace, job.ticket).catch(() => undefined);
    const lines = text?.split('\n') ?? [];
    const at = lines.indexOf(fixMarker(key));
    const fix = at < 0 ? undefined : Number(/^## Fix (\d+)/.exec(lines.slice(0, at).reverse().find((line) => line.startsWith('## Fix ')) ?? '')?.[1]);
    const history = new TicketHistory(ports.settings.config.stateDir);
    if (fix !== undefined && Number.isInteger(fix) && !(await history.read(job.workspace, job.ticket)).some((each) => each.kind === 'fix_added' && each.continuation === key)) {
      missing.push(() => history.append(job.workspace, job.ticket, { kind: 'fix_added', by: 'factory', sha256: createHash('sha256').update(text!, 'utf8').digest('hex'), fix, continuation: key }));
    }
    if (fix !== undefined) {
      await event('simplify_chosen', { choice: 'simplify', suggestions });
    }
  }
  if (repair) {
    for (const make of missing) {
      await make();
    }
  }
  return repair || missing.length === 0;
}

// The delivery evidence a held Say's prompt is recorded with (runner.ts's sayMarker: the ID of the
// request the runner applies, and the continuation's that sends it); none for a quick fix or outside a
// held Say.
export function sayEvidence(quick: boolean): string | undefined {
  const request = quick ? undefined : sayScope.getStore();
  return request === undefined ? undefined : sayMarker(request, continuationScope.getStore());
}
