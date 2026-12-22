// The reports sf prints from the state directory without sf serve: `sf metrics` (the gate's cost and
// yield, src/metrics.ts) and `sf budget <workspace>` (the workspace's budget calibration,
// src/budget-calibration.ts, computed as the Goals page computes it). Loaded by src/cli-main.ts.
import { parseArgs } from 'node:util';
import type { BudgetCalibration } from './budget-calibration.js';
import { checkName, UsageError } from './commands.js';
import { stateDir } from './config.js';
import { Goals } from './goals.js';
import { JobStore } from './jobs.js';
import { collectMetrics, metricsLines } from './metrics.js';

// `sf metrics`: the gate's runs, tokens, items and yield per job and in total.
export async function metrics(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { since: { type: 'string' }, json: { type: 'boolean' } } });
  if (positionals.length > 1) {
    throw new UsageError(`unexpected argument "${positionals[1]}".`);
  }
  const since = values.since;
  if (since !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(since) || Number.isNaN(Date.parse(since)) || new Date(since).toISOString().slice(0, 10) !== since)) {
    throw new UsageError(`--since must be a date YYYY-MM-DD, got "${since}".`);
  }
  const result = await collectMetrics(new JobStore(stateDir()), { workspace: positionals[0], since });
  console.log(values.json === true ? JSON.stringify(result, null, 2) : metricsLines(result).join('\n'));
}

// The columns of the calibration table, as the Goals page shows them.
export const BUDGET_COLUMNS = ['Points', 'Provider', 'Unit', 'Observed', 'Measured', 'Measured share', 'Partial', 'Without usable measurements', 'Median', 'Warning', 'Stop', 'Reason'] as const;

// A value as the text shows it: a number in full, a null as —.
const cell = (value: number | string | null): string => (value === null ? '—' : String(value));

// The calibration as text: the workspace, the window, the sample minimum, what the
// thresholds do, the table and the coverage.
export function budgetLines(report: BudgetCalibration): string[] {
  const { coverage } = report;
  return [
    `Workspace: ${report.workspace}`,
    `Landing window (UTC): ${report.window_start} to ${report.window_end}`,
    `Minimum measured runs: ${report.minimum_samples}`,
    'Codex usage only warns, at 2× the median; Claude cost warns at 2× and stops at 3×.',
    '',
    BUDGET_COLUMNS.join(' | '),
    ...report.rows.map((row) => [
      row.points, row.provider, row.unit, row.observed, row.measured, row.measured_share, row.partial, row.without_usable_measurements, row.median, row.proposed_warning, row.proposed_stop, row.reason,
    ].map(cell).join(' | ')),
    '',
    'Coverage:',
    `Unpointed runs: ${coverage.unpointed_runs}`,
    `Undated landings: ${coverage.undated_landings}`,
    `Truncated: ${coverage.truncated}`,
    `Unreadable: ${coverage.unreadable}`,
    `Events skipped: ${coverage.events_skipped}`,
    `Scan incomplete: ${coverage.scan_incomplete ? 'yes' : 'no'}`,
  ];
}

// `sf budget <workspace> [--json]`: the workspace's budget calibration, read-only.
export async function budgetCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { json: { type: 'boolean' } } });
  if (positionals.length === 0) {
    throw new UsageError('budget needs a workspace name.');
  }
  if (positionals.length > 1) {
    throw new UsageError(`unexpected argument "${positionals[1]}".`);
  }
  const workspace = checkName(positionals[0]);
  const state = stateDir();
  const payload = await new Goals(state, new JobStore(state)).compute({ workspace });
  const report = payload.budget_calibration!;
  console.log(values.json === true ? JSON.stringify(report, null, 2) : budgetLines(report).join('\n'));
}
