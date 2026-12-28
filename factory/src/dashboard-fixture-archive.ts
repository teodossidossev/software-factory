// The archived run of a workspace's own steps for dashboard captures, and the reads of its files. Its
// command left the same files as the completed job's.
/// <reference path="../web/types.d.ts" />
import { at, COMPLETED_STREAM, letterFile } from './dashboard-fixture-streams.js';
import { FIXTURE_WORKSPACE } from './dashboard-fixture-stats.js';

const TICKET = 'SF-36';
const RUN = at('09:00');
export const RESULTS_PAGE = `#archive/${FIXTURE_WORKSPACE}/${TICKET}/${encodeURIComponent(RUN)}/mr`;
export const RESULTS_FILE_PATH = `/api/jobs/${FIXTURE_WORKSPACE}/${TICKET}/step-file`;

type Entry = Extract<StreamEntry, { t: 'own_step' }>;
const counted = COMPLETED_STREAM.find((entry): entry is Entry => entry.t === 'own_step' && entry.files !== undefined)!;

const saved = (step: string, attempt: string, result: Partial<ArchivedResult>): ArchivedStep =>
  ({ step, state: 'saved', result: { attempt, iteration: 0, status: 'pass', summary: '', error: null, findings: [], left_out: 0, ...result } });

export const ARCHIVED_RESULTS: ArchivedResultsView = {
  kind: 'results', workspace: FIXTURE_WORKSPACE, ticket: TICKET, created_at: RUN,
  steps: [
    saved('read_greetings', '20261210T090100000Z-00000001', {
      summary: 'The three greetings are a formal one, a casual one and one with the reader’s name.', left_out: 2,
      findings: [{ severity: 'advice', path: 'docs/greetings.md', line: 12, text: '[follow_up] The formal greeting has two sentences. One may be enough.', source: 'read_greetings' }],
    }),
    saved(counted.step, counted.attempt!, { summary: counted.summary, exit_code: counted.exit_code!, files: counted.files! }),
    { step: 'shorten', state: 'left_out', result: null },
    saved('go_on', '20261210T091200000Z-00000003', { summary: 'Compare all three of them.', answer: 'yes' }),
    saved('compare_greetings', '20261210T091300000Z-00000004', { summary: 'The greeting with the reader’s name is the warmest and as short as the casual one.' }),
  ],
};

// Undefined for any other run of the ticket.
export const archivedFile = (query: URLSearchParams): ReturnType<typeof letterFile> => (query.get('run') === RUN ? letterFile(query) : undefined);
