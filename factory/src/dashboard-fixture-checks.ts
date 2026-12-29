// The recurring kinds of review finding for dashboard captures: one workspace with a kind of each of
// the three sorts, and one without kinds. They stand apart from dashboard-fixtures.ts for its size.
/// <reference path="../web/types.d.ts" />
import { FIXTURE_WORKSPACE } from './dashboard-fixture-stats.js';
import { FACTORY_WORKSPACE } from './workspace-engine.js';

export const CHECKS: WorkspaceKinds[] = [
  {
    workspace: FIXTURE_WORKSPACE, state: 'kinds', date: '2026-12-10', findings: 42, tickets: 17,
    kinds: [
      {
        id: 'kind-0652ce4290e6', sentence: 'Cover every new error path with a test that triggers it.', check: 'review', findings: 9, tickets: 6,
        examples: [
          { ticket: 'SF-3', problem: 'The greeting falls back to an empty text when the names cannot be read, and no test makes that read fail.' },
          { ticket: 'SF-2', problem: 'No test covers the start page when the greeting is missing.' },
          { ticket: 'SF-35', problem: 'The letter count throws for an empty file. The tests only have files with text.' },
        ],
      },
      {
        id: 'kind-6e09112141ca', sentence: 'Remove the output that you added while looking for a fault.', check: 'rule', findings: 5, tickets: 3,
        examples: [
          { ticket: 'SF-3', problem: 'src/greeting.ts still writes every name to the console.' },
          { ticket: 'SF-5', problem: 'A console.log is left in the landing loop. It prints once a second.' },
          { ticket: 'SF-2', problem: 'The start page logs the greeting on every redraw.' },
        ],
      },
      {
        id: 'kind-f38f121ddec2', sentence: 'Change the example of a setting together with the setting.', check: 'code', findings: 3, tickets: 2,
        examples: [
          { ticket: 'SF-5', problem: 'The new setting for the hold time is missing in the example file.' },
          { ticket: 'SF-5', problem: 'The example still has the old name of the queue setting.' },
          { ticket: 'SF-4', problem: 'The default in the example differs from the one in the code.' },
        ],
      },
    ],
  },
  { workspace: FACTORY_WORKSPACE, state: 'none', date: null, findings: null, tickets: null, kinds: [] },
];
