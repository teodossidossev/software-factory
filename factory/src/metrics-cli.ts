// Read metrics and budget reports from the state directory without sf serve.
import { parseArgs } from 'node:util';
import type { BudgetCalibration } from './budget-calibration.js';
import { checkName, UsageError } from './commands.js';
import { stateDir } from './config.js';
import { Goals } from './goals.js';
import { JobStore } from './jobs.js';
import { collectMetrics, metricsLines } from './metrics.js';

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

// Keep these columns in the same order as the table on the page Stats.
export const BUDGET_COLUMNS = ['Points', 'Provider', 'Unit', 'Observed', 'Measured', 'Measured share', 'Partial', 'Without usable measurements', 'Median', 'Warning', 'Stop', 'Reason'] as const;

const cell = (value: number | string | null): string => (value === null ? '—' : String(value));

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
