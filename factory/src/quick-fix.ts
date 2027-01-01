// The records of the quick fix that an earlier release offered. They decide no review: every change
// takes the ordinary round.
import * as z from 'zod/v4';

export const QUICK_FIX_STATES = ['ready_for_human_review', 'handed_over'] as const;
export type QuickFixFrom = (typeof QUICK_FIX_STATES)[number];

const OBJECT_ID = /^[0-9a-f]{40,64}$/;

// What job.json of an earlier release can hold. tree is the tree of the handed-over or prepared
// commit, accepted the paths marked in the iteration before it. Neither accepts anything here.
export const quickFixSchema = z.strictObject({
  from: z.enum(QUICK_FIX_STATES),
  tree: z.string().regex(OBJECT_ID),
  accepted: z.array(z.string()),
});
export type QuickFix = z.output<typeof quickFixSchema>;

export interface QuickFixEvent {
  type: 'quick_fix';
  action: 'asked' | 'quick' | 'full';
  from?: QuickFixFrom;
  files?: number;
  lines?: number;
  reasons?: string[];
}

export function withoutQuickFix<T extends { quick_fix?: QuickFix }>(job: T): T {
  const copy = { ...job };
  delete copy.quick_fix;
  return copy;
}
