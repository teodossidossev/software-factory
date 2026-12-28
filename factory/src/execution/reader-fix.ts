// What the readers after Implement hand to the Implementer: the text of their one Fix, how the row stands
// at the end of a reader, and what a stop says of an answer that was saved and not followed. See ADR
// 0006, Several readers after Implement.
// own-step.ts reads the saved ends, so the words about left-out comments come in with each reader.
import { oneLine } from '../review.js';
import type { ResultFinding } from '../review-results.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import type { ConditionResult } from '../workflow-conditions.js';
import { currentResults, readersAfter, restOfRow } from '../workflow-readers.js';
import type { EffectiveWorkflow } from '../workflow.js';

type Change = Pick<ResultFinding, 'path' | 'line' | 'text'>;

// A reader that asked for changes. left says how many of its comments were left out.
export interface AskedReader { stepId: string; findings: readonly Change[]; left: string }

function blockOf(iteration: number, { stepId, findings, left }: AskedReader): string {
  const placeOf = ({ path, line }: Change): string => (path === null ? '' : `\`${oneLine(path)}${line === null ? '' : `:${line}`}\`: `);
  return [`The step ${stepId} read iteration ${iteration} and asks for these changes${left}:`, ...findings.map((finding) => `- ${placeOf(finding)}${oneLine(finding.text.replace(/^\[change\] /, ''))}`)].join('\n');
}

// One block for each reader that asked for a change, in the order of the row.
export const readersFix = (iteration: number, asked: readonly AskedReader[]): string => asked.map((reader) => blockOf(iteration, reader)).join('\n\n');

// Use review_failed so Retry review or a message can recover the saved answer.
export const waitingStop = (error: unknown, next: string): { code: string; message: string } =>
  ({ code: 'review_failed', message: `${(error instanceof Error ? error.message : String(error)).slice(0, 600)}\n${next}` });

const nextFrom = (stepId: string, changes: number): string => (changes > 0
  ? `The changes the step ${stepId} asks for (${changes}) were not sent to the Implementer. Retry review sends them, and so does a message, before your text.`
  : `The step ${stepId} has no change for the Implementer. Retry review goes on with the reviews. A message goes to the Implementer, and the reviews follow.`);

// left holds the readers behind this one that would run, and asked those that asked for a change, both
// by ID in the order of the row. changes counts what the asking readers want changed.
export interface RowEnd { left: string[]; asked: string[]; changes: number }

// Undefined when the step is not a reader of a row. ended is the end of this reader where the checkpoint
// does not hold it yet, and facts those that its gate reads.
export function rowEnd(workflow: EffectiveWorkflow, { attempts, results, context }: Pick<WorkflowCheckpointV1, 'attempts' | 'results' | 'context'>, stepId: string, ended?: ConditionResult, facts: Readonly<Record<string, boolean>> = context.facts): RowEnd | undefined {
  const after = readersAfter(workflow);
  const at = after.readers.findIndex(({ step }) => step.id === stepId);
  if (!after.row || at < 0) {
    return undefined;
  }
  const current: Readonly<Record<string, ConditionResult>> = currentResults(workflow, results, attempts);
  const walked = ended === undefined ? current : { ...current, [stepId]: ended };
  const { left, asked } = restOfRow(after, at, { facts, results: walked });
  return { left: left.map(({ id }) => id), asked: asked.map(({ id }) => id), changes: asked.reduce((sum, { id }) => sum + walked[id]!.findings.length, 0) };
}

// Where a saved answer leads that was not followed. changes counts those of this step alone.
export function answerNext(stepId: string, changes: number, row?: RowEnd): string {
  if (row === undefined) {
    return nextFrom(stepId, changes);
  }
  if (row.left.length > 0) {
    return `The answer of the step ${stepId} is saved. Retry review goes on with the next reader. A message goes to the Implementer,${row.asked.length > 0 ? ' with what the readers asked for,' : ''} and the reviews follow without the readers that are left.`;
  }
  return row.asked.length === 0 ? nextFrom(stepId, 0)
    : `The changes the readers asked for (${row.changes}) were not sent to the Implementer. Retry review sends them, and so does a message, before your text.`;
}
