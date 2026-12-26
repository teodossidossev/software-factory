// Workflow budget thresholds freeze at claim (ADR 0006, "Budget fuse").
// Codex calibration proposes warnings only. Honor any Codex stop frozen in the snapshot.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { BudgetCalibration, BudgetProvider } from './budget-calibration.js';

// Calibration and fuse validation share this minimum without a runtime import cycle.
export const BUDGET_MIN_SAMPLES = 5;
import type { TaskPoints } from './jobs.js';
import type { Limits } from './workflow-schema.js';

export const BUDGET_PROVIDERS = ['claude', 'codex'] as const satisfies readonly BudgetProvider[];
export const FUSE_REASONS = ['insufficient_samples', 'unusable_median', 'missing_points', 'calibration_failed'] as const;
export type FuseReason = (typeof FUSE_REASONS)[number];
export const USAGE_OF = { claude: 'claude_usd', codex: 'codex_tokens' } as const satisfies Record<BudgetProvider, string>;
export type BudgetUsageKey = (typeof USAGE_OF)[BudgetProvider];
export const UNIT_OF = { claude: 'usd', codex: 'tokens' } as const satisfies Record<BudgetProvider, string>;
export type BudgetUnit = (typeof UNIT_OF)[BudgetProvider];

export interface BudgetFuseEntry {
  median: number | null;
  warning: number | null;
  stop: number | null;
  reason: FuseReason | null;
  measured: number;
}

export interface FrozenBudgetFuse {
  window_start: string;
  window_end: string;
  coverage: BudgetCalibration['coverage'] | null;
  providers: Record<BudgetProvider, BudgetFuseEntry>;
}

export type CapSource = 'absolute' | 'calibrated';
export interface EffectiveCap {
  cap: number;
  source: CapSource;
}

// Null disables that cap or warning.
export interface EffectiveCaps {
  caps: Record<BudgetUsageKey, EffectiveCap | null>;
  warnings: Record<BudgetUsageKey, number | null>;
}

// Amount is the measured total at the first warning, in the provider's unit.
export interface BudgetWarning {
  event_id: string;
  ts: string;
  iteration: number;
  provider: BudgetProvider;
  amount: number;
  unit: BudgetUnit;
  warning: number;
}

const time = z.iso.datetime().refine((text) => Number.isFinite(Date.parse(text)));
const amount = z.number().min(0).nullable();
const count = z.int().min(0);
const entrySchema = z.strictObject({ median: amount, warning: amount, stop: amount, reason: z.enum(FUSE_REASONS).nullable(), measured: count });
const coverageSchema = z.strictObject({
  unpointed_runs: count, undated_landings: count, truncated: count, unreadable: count, events_skipped: count, scan_incomplete: z.boolean(),
});
const entryValid = (provider: BudgetProvider, entry: BudgetFuseEntry): boolean => {
  const none = entry.warning === null && entry.stop === null;
  switch (entry.reason) {
    case 'missing_points':
    case 'calibration_failed':
      return entry.measured === 0 && entry.median === null && none;
    case 'insufficient_samples':
      return entry.measured < BUDGET_MIN_SAMPLES && entry.median === null && none;
    case 'unusable_median':
      return entry.measured >= BUDGET_MIN_SAMPLES && entry.median === 0 && none;
    case null:
      return entry.measured >= BUDGET_MIN_SAMPLES && entry.median !== null && entry.median > 0 && entry.warning === entry.median * 2
        && (entry.stop === entry.median * 3 || (provider === 'codex' && entry.stop === null));
  }
};
export const budgetFuseSchema = z.strictObject({
  window_start: time, window_end: time, coverage: coverageSchema.nullable(),
  providers: z.strictObject({ claude: entrySchema, codex: entrySchema }),
}).refine((fuse) => {
  const entries = BUDGET_PROVIDERS.map((provider) => fuse.providers[provider]);
  const unavailable = entries.filter((entry) => entry.reason === 'missing_points' || entry.reason === 'calibration_failed');
  // Null coverage means both providers lack points or both lack calibration.
  const alike = unavailable.length === 0 ? fuse.coverage !== null : unavailable.length === entries.length && fuse.coverage === null && entries.every((entry) => entry.reason === entries[0]!.reason);
  return alike && BUDGET_PROVIDERS.every((provider) => entryValid(provider, fuse.providers[provider])) && Date.parse(fuse.window_start) <= Date.parse(fuse.window_end);
});
export const budgetWarningSchema = z.strictObject({
  event_id: z.string().regex(/^[0-9a-f]{64}$/), ts: time, iteration: count, provider: z.enum(BUDGET_PROVIDERS), amount: z.number().min(0), unit: z.enum(['usd', 'tokens']),
  warning: z.number().positive(),
}).refine((warning) => warning.unit === UNIT_OF[warning.provider] && warning.amount >= warning.warning);

// Both ends of the calibration window are inclusive.
function windowOf(report: Pick<BudgetCalibration, 'window_start' | 'window_end'>): Pick<FrozenBudgetFuse, 'window_start' | 'window_end'> {
  return { window_start: report.window_start, window_end: report.window_end };
}

// Returns undefined if either provider has no calibration row for these points.
export function freezeBudgetFuse(report: BudgetCalibration, points: TaskPoints): FrozenBudgetFuse | undefined {
  const entry = (provider: BudgetProvider): BudgetFuseEntry | undefined => {
    const row = report.rows.find((each) => each.points === points && each.provider === provider);
    return row === undefined ? undefined : { median: row.median, warning: row.proposed_warning, stop: row.proposed_stop, reason: row.reason, measured: row.measured };
  };
  const [claude, codex] = [entry('claude'), entry('codex')];
  return claude === undefined || codex === undefined ? undefined : { ...windowOf(report), coverage: { ...report.coverage }, providers: { claude, codex } };
}

const unavailableEntry = (reason: 'missing_points' | 'calibration_failed'): BudgetFuseEntry => ({ median: null, warning: null, stop: null, reason, measured: 0 });

export function unavailableFuse(reason: 'missing_points' | 'calibration_failed', at: string, windowMs: number): FrozenBudgetFuse {
  const end = Date.parse(at);
  return {
    window_start: new Date(end - windowMs).toISOString(), window_end: new Date(end).toISOString(), coverage: null,
    providers: { claude: unavailableEntry(reason), codex: unavailableEntry(reason) },
  };
}

export const calibrationOff = (fuse: FrozenBudgetFuse | undefined): boolean => fuse !== undefined && BUDGET_PROVIDERS.every((provider) => fuse.providers[provider].reason === 'calibration_failed');

// The absolute cap wins a tie with the calibrated stop (ADR 0006, "Budget fuse").
export function effectiveCaps(limits: Pick<Limits, 'cost_usd' | 'codex_tokens'>, fuse: FrozenBudgetFuse | undefined): EffectiveCaps {
  const absolute: Record<BudgetUsageKey, number | null> = { claude_usd: limits.cost_usd, codex_tokens: limits.codex_tokens };
  const caps = {} as EffectiveCaps['caps'];
  const warnings = {} as EffectiveCaps['warnings'];
  for (const provider of BUDGET_PROVIDERS) {
    const key = USAGE_OF[provider];
    const fixed = absolute[key];
    const stop = fuse?.providers[provider].stop ?? null;
    caps[key] = stop !== null && (fixed === null || stop < fixed) ? { cap: stop, source: 'calibrated' } : fixed === null ? null : { cap: fixed, source: 'absolute' };
    warnings[key] = fuse?.providers[provider].warning ?? null;
  }
  return { caps, warnings };
}

// The ID is stable across retries so Stream can deduplicate each note per run.
export function budgetEventId(workspace: string, ticket: string, createdAt: string, type: 'budget_warning' | 'budget_calibration_off'): string {
  return createHash('sha256').update(JSON.stringify([workspace, ticket, createdAt, type]), 'utf8').digest('hex');
}

// If both providers reached their warnings, Claude wins.
// The caller commits the warning once per run.
export function reachedWarning(
  warnings: EffectiveCaps['warnings'], totals: Readonly<Record<BudgetUsageKey, { total: number }>>, run: { workspace: string; ticket: string; created_at: string; iteration: number; ts: string },
): BudgetWarning | undefined {
  for (const provider of BUDGET_PROVIDERS) {
    const key = USAGE_OF[provider];
    const warning = warnings[key];
    if (warning !== null && totals[key].total >= warning) {
      return {
        event_id: budgetEventId(run.workspace, run.ticket, run.created_at, 'budget_warning'), ts: run.ts, iteration: run.iteration, provider, amount: totals[key].total, unit: UNIT_OF[provider], warning,
      };
    }
  }
  return undefined;
}

// Round the shortest decimal text so 1.005 becomes 1.01. Exponents use Math.round.
function halfUp(value: number, digits: number): string {
  const text = String(Math.abs(value));
  if (/e/i.test(text)) {
    return (Math.round(value * 10 ** digits) / 10 ** digits).toFixed(digits);
  }
  const [whole, fraction = ''] = text.split('.') as [string, string?];
  const padded = `${whole}${fraction.padEnd(digits + 1, '0').slice(0, digits + 1)}`;
  const kept = BigInt(padded.slice(0, -1)) + (Number(padded.at(-1)) >= 5 ? 1n : 0n);
  const scaled = kept.toString().padStart(digits + 1, '0');
  const result = digits === 0 ? scaled : `${scaled.slice(0, -digits)}.${scaled.slice(-digits)}`;
  return `${value < 0 && /[1-9]/.test(result) ? '-' : ''}${result}`;
}

export const budgetAmount = (value: number, unit: BudgetUnit): string => halfUp(value, unit === 'usd' ? 2 : 0);

const PROVIDER_NAME: Record<BudgetProvider, string> = { claude: 'Claude', codex: 'Codex' };
const UNIT_NAME: Record<BudgetUnit, string> = { usd: 'USD', tokens: 'tokens' };

export function budgetWarningText(warning: Pick<BudgetWarning, 'provider' | 'amount' | 'unit' | 'warning'>): string {
  return `Budget warning: ${PROVIDER_NAME[warning.provider]} reached 2× typical cost (${budgetAmount(warning.amount, warning.unit)} ${UNIT_NAME[warning.unit]} of ${budgetAmount(warning.warning, warning.unit)})`;
}

export const CALIBRATION_OFF_TEXT = 'Calibrated budget off';

export function costStopMessage(reason: { usage: string; provider?: BudgetProvider; measured_total?: number; effective_cap?: number; source?: CapSource }): string {
  const { provider, measured_total: total, effective_cap: cap, source } = reason;
  if (provider === undefined || total === undefined || cap === undefined || source === undefined) {
    return `Workflow cost limit reached for ${reason.usage}.`;
  }
  const unit = UNIT_OF[provider];
  return `Workflow cost limit reached for ${reason.usage}: ${budgetAmount(total, unit)} ${UNIT_NAME[unit]} of the ${source} cap ${budgetAmount(cap, unit)}.`;
}

// Pass only budget warning or calibration-off events. Undefined means unusable display fields.
export function budgetStreamText(record: Record<string, unknown>): string | undefined {
  if (typeof record.event_id !== 'string') {
    return undefined;
  }
  if (record.type === 'budget_calibration_off') {
    return CALIBRATION_OFF_TEXT;
  }
  const { provider, amount: value, warning } = record;
  const unit = provider === 'claude' || provider === 'codex' ? UNIT_OF[provider] : undefined;
  if (unit === undefined || (provider !== 'claude' && provider !== 'codex') || record.unit !== unit || typeof value !== 'number' || typeof warning !== 'number' || !Number.isFinite(value) || !Number.isFinite(warning)) {
    return undefined;
  }
  return budgetWarningText({ provider, unit, amount: value, warning });
}
