// The budget fuse of a workflow job (ADR 0006, "Budget fuse"): the thresholds a claim freezes in its
// snapshot (FrozenBudgetFuse, payload.budget_fuse of src/workflow-snapshot.ts), the caps a dispatch
// applies (EffectiveCaps), the warning a settlement commits (BudgetWarning, the checkpoint's
// budget_warning) and the Stream's two notes.
//
// The fuse: the calibration window (ISO, both ends included), the calibration's coverage (null when
// no calibration was read) and, by provider, the cohort's median, the warning (2×) and stop (3×)
// thresholds, the reason they are missing and the measured runs behind them, as the workspace's
// calibration (src/budget-calibration.ts) gave them for the claim's frozen points. Codex usage only
// warns: its stop is null, except in a snapshot frozen before that, whose 3× stop still holds. An
// unpointed claim freezes missing_points and a calibration that failed or gave no report
// calibration_failed: zero samples, every amount null, coverage null.
//
// The effective cap of a provider: the lower of the absolute cap (limits.cost_usd, limits.codex_tokens)
// and the frozen stop, the absolute one on a tie; either alone when the other is off; none without
// both. The warning is the frozen warning alone.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { BudgetCalibration, BudgetProvider } from './budget-calibration.js';

// The measured runs a cohort needs for a median (src/budget-calibration.ts's calibration and this
// module's fuse validation share it; defined here, which imports no runtime module of the factory).
export const BUDGET_MIN_SAMPLES = 5;
import type { TaskPoints } from './jobs.js';
import type { Limits } from './workflow-schema.js';

export const BUDGET_PROVIDERS = ['claude', 'codex'] as const satisfies readonly BudgetProvider[];
export const FUSE_REASONS = ['insufficient_samples', 'unusable_median', 'missing_points', 'calibration_failed'] as const;
export type FuseReason = (typeof FUSE_REASONS)[number];
// The provider's usage key in a job's totals (src/workflow-evaluator.ts's UsageKey) and its unit.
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

// The caps and warnings a dispatch and a settlement apply, by usage key.
export interface EffectiveCaps {
  caps: Record<BudgetUsageKey, EffectiveCap | null>;
  warnings: Record<BudgetUsageKey, number | null>;
}

// The warning a settlement committed: the first one that reached a frozen warning, its provider, the
// measured total it reached (amount) and the warning, in the provider's unit. event_id: its event's.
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
// An entry as the calibration makes it (src/budget-calibration.ts): unavailable (missing_points,
// calibration_failed) with no sample and no amount; sparse (insufficient_samples) under
// BUDGET_MIN_SAMPLES measured runs, without a median or thresholds; unusable (unusable_median) with
// enough runs and a median of zero, without thresholds; supported (no reason) with enough runs, a
// positive median, its 2× warning and its 3× stop, or for Codex no stop (the 3× one is of a snapshot
// frozen when Codex still stopped).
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
  // Unavailable for both providers alike, with no coverage; otherwise a coverage read.
  const alike = unavailable.length === 0 ? fuse.coverage !== null : unavailable.length === entries.length && fuse.coverage === null && entries.every((entry) => entry.reason === entries[0]!.reason);
  return alike && BUDGET_PROVIDERS.every((provider) => entryValid(provider, fuse.providers[provider])) && Date.parse(fuse.window_start) <= Date.parse(fuse.window_end);
});
export const budgetWarningSchema = z.strictObject({
  event_id: z.string().regex(/^[0-9a-f]{64}$/), ts: time, iteration: count, provider: z.enum(BUDGET_PROVIDERS), amount: z.number().min(0), unit: z.enum(['usd', 'tokens']),
  warning: z.number().positive(),
}).refine((warning) => warning.unit === UNIT_OF[warning.provider] && warning.amount >= warning.warning);

// The report's calibration window, both ends included (src/budget-calibration.ts).
function windowOf(report: Pick<BudgetCalibration, 'window_start' | 'window_end'>): Pick<FrozenBudgetFuse, 'window_start' | 'window_end'> {
  return { window_start: report.window_start, window_end: report.window_end };
}

// The fuse of a pointed claim from the workspace's calibration: the report's values and reasons for
// the claim's points; undefined when the report has no row of the points for a provider (no report).
export function freezeBudgetFuse(report: BudgetCalibration, points: TaskPoints): FrozenBudgetFuse | undefined {
  const entry = (provider: BudgetProvider): BudgetFuseEntry | undefined => {
    const row = report.rows.find((each) => each.points === points && each.provider === provider);
    return row === undefined ? undefined : { median: row.median, warning: row.proposed_warning, stop: row.proposed_stop, reason: row.reason, measured: row.measured };
  };
  const [claude, codex] = [entry('claude'), entry('codex')];
  return claude === undefined || codex === undefined ? undefined : { ...windowOf(report), coverage: { ...report.coverage }, providers: { claude, codex } };
}

const unavailableEntry = (reason: 'missing_points' | 'calibration_failed'): BudgetFuseEntry => ({ median: null, warning: null, stop: null, reason, measured: 0 });

// The fuse of a claim without a usable calibration: unpointed (missing_points), or a calibration
// that failed or gave no report (calibration_failed); the window ends at the claim's time.
export function unavailableFuse(reason: 'missing_points' | 'calibration_failed', at: string, windowMs: number): FrozenBudgetFuse {
  const end = Date.parse(at);
  return {
    window_start: new Date(end - windowMs).toISOString(), window_end: new Date(end).toISOString(), coverage: null,
    providers: { claude: unavailableEntry(reason), codex: unavailableEntry(reason) },
  };
}

// Whether the fuse's calibration failed: the claim's Stream note (budget_calibration_off).
export const calibrationOff = (fuse: FrozenBudgetFuse | undefined): boolean => fuse !== undefined && BUDGET_PROVIDERS.every((provider) => fuse.providers[provider].reason === 'calibration_failed');

// The caps and warnings of a workflow's limits with its frozen fuse (the file's header).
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

// A note's event ID: the SHA-256 of the run (workspace, ticket, created_at) and the note's type.
export function budgetEventId(workspace: string, ticket: string, createdAt: string, type: 'budget_warning' | 'budget_calibration_off'): string {
  return createHash('sha256').update(JSON.stringify([workspace, ticket, createdAt, type]), 'utf8').digest('hex');
}

// The warning the totals reach: the first provider in order whose total reached its frozen warning
// (an overshoot too); undefined when none does. The caller commits it once per run.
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

// A decimal number's text rounded half up to the digits, without grouping: from its shortest form
// (what the number reads as), so 1.005 is 1.01; an exponent form falls back to Math.round.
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

// An amount as the Stream shows it: USD to two decimals, tokens whole, halves up, ungrouped.
export const budgetAmount = (value: number, unit: BudgetUnit): string => halfUp(value, unit === 'usd' ? 2 : 0);

const PROVIDER_NAME: Record<BudgetProvider, string> = { claude: 'Claude', codex: 'Codex' };
const UNIT_NAME: Record<BudgetUnit, string> = { usd: 'USD', tokens: 'tokens' };

// The warning's note, as the Stream and the notification show it.
export function budgetWarningText(warning: Pick<BudgetWarning, 'provider' | 'amount' | 'unit' | 'warning'>): string {
  return `Budget warning: ${PROVIDER_NAME[warning.provider]} reached 2× typical cost (${budgetAmount(warning.amount, warning.unit)} ${UNIT_NAME[warning.unit]} of ${budgetAmount(warning.warning, warning.unit)})`;
}

export const CALIBRATION_OFF_TEXT = 'Calibrated budget off';

// A cost stop's message (src/execution/workflow-dispatch.ts's workflowStop): the usage it reached,
// and for an enriched stop the measured total, the effective cap and its source.
export function costStopMessage(reason: { usage: string; provider?: BudgetProvider; measured_total?: number; effective_cap?: number; source?: CapSource }): string {
  const { provider, measured_total: total, effective_cap: cap, source } = reason;
  if (provider === undefined || total === undefined || cap === undefined || source === undefined) {
    return `Workflow cost limit reached for ${reason.usage}.`;
  }
  const unit = UNIT_OF[provider];
  return `Workflow cost limit reached for ${reason.usage}: ${budgetAmount(total, unit)} ${UNIT_NAME[unit]} of the ${source} cap ${budgetAmount(cap, unit)}.`;
}

// The Stream's text of a budget_warning or budget_calibration_off line (src/job-stream.ts); undefined
// for one whose fields do not hold.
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
