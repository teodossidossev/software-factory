// What the Goals page (src/goals.ts) shows of a week's Tasks after their merge: the findings of
// human reviews on their merge requests (the MR findings records, src/mr-findings.ts) and the bugs
// linked to their first landing (src/bug-links.ts). Both are matched to the Task's selected first
// landing only: a record is the landing run's own (in its directory) with that run's created_at,
// the landing's time and the canonical key of the merge request the landing names
// (recordOfLanding), a link names the same created_at and time, so a record or a link of another
// run, one outside the scan among them, never counts for a later one.
//
// Findings: every completed Task of the week is one of covered (its matching record is complete),
// pending (a record still pending, or a landing whose run is not archived yet and has none) or a
// gap (an archived run without a record: one archived before records or whose staging failed; a
// record that cannot be read, is malformed or is of another run or landing; a record that ended as
// a gap). findings: the covered Tasks' roots, each merge request's root once in the week.
//
// Bugs: the links of the landing reported in (merged_at, merged_at + 720 h], late entries included;
// a Task whose host merge time is unknown adds none. A Task whose links file cannot be read or is
// malformed counts as a link gap. maturity: immature when a known window ends after generated_at;
// otherwise unknown when a merge time is missing or the week has no Task; else mature.
import { type BugLinksFile, linkOfLanding } from './bug-links.js';
import type { JobFacts } from './goals-records.js';
import type { Landing } from './landings.js';
import { recordOfLanding } from './mr-findings.js';

export const BUG_WINDOW_MS = 720 * 60 * 60 * 1000;

export interface GoalsHumanFindings {
  findings: number;
  covered: number;
  pending: number;
  gaps: number;
}

export interface GoalsLinkedBugs {
  known: number;
  merge_time_known: number;
  link_gaps: number;
  maturity: 'mature' | 'immature' | 'unknown';
}

// One Task's findings: covered with its merge request's key and its roots' ids, pending or a gap.
export type TicketFindings = { state: 'covered'; mr_key: string; roots: string[] } | { state: 'pending' | 'gap' };

// One Task's bugs: its host merge time, the links in its window, whether its links file is a gap.
export interface TicketBugs {
  merged_at: string | null;
  known: number;
  link_gap: boolean;
}

// The findings of the landing run's record (see the top of the file).
export function ticketFindings(run: Pick<JobFacts, 'archived' | 'created_at' | 'findings'>, landing: Pick<Landing, 'ts' | 'mr'>): TicketFindings {
  const record = run.findings;
  if (record === null) {
    return { state: run.archived ? 'gap' : 'pending' };
  }
  if (record === 'invalid' || !recordOfLanding(record, run.created_at, landing)) {
    return { state: 'gap' };
  }
  if (record.status === 'complete' && record.mr_key !== null) {
    return { state: 'covered', mr_key: record.mr_key, roots: record.roots.map((root) => root.id) };
  }
  return { state: record.status === 'pending' ? 'pending' : 'gap' };
}

// The bugs of the landing (see the top of the file).
export function ticketBugs(links: BugLinksFile | 'invalid' | undefined, run: Pick<JobFacts, 'created_at'>, landing: Pick<Landing, 'ts'>, mergedAt: string | null): TicketBugs {
  if (links === 'invalid') {
    return { merged_at: mergedAt, known: 0, link_gap: true };
  }
  const start = mergedAt === null ? NaN : Date.parse(mergedAt);
  const known = Number.isFinite(start)
    ? (links?.links ?? []).filter((link) => {
      const reported = Date.parse(link.reported_at);
      return linkOfLanding(link, run.created_at, landing.ts) && reported > start && reported <= start + BUG_WINDOW_MS;
    }).length
    : 0;
  return { merged_at: mergedAt, known, link_gap: false };
}

export function weekFindings(rows: readonly TicketFindings[]): GoalsHumanFindings {
  const roots = new Set<string>();
  for (const row of rows) {
    if (row.state === 'covered') {
      row.roots.forEach((root) => roots.add(JSON.stringify([row.mr_key, root])));
    }
  }
  return {
    findings: roots.size, covered: rows.filter((row) => row.state === 'covered').length,
    pending: rows.filter((row) => row.state === 'pending').length, gaps: rows.filter((row) => row.state === 'gap').length,
  };
}

export function weekBugs(rows: readonly TicketBugs[], generatedAt: Date): GoalsLinkedBugs {
  const dated = rows.filter((row) => row.merged_at !== null);
  const open = dated.some((row) => Date.parse(row.merged_at!) + BUG_WINDOW_MS > generatedAt.getTime());
  const maturity = open ? 'immature' : rows.length === 0 || dated.length < rows.length ? 'unknown' : 'mature';
  return {
    known: rows.reduce((total, row) => total + row.known, 0), merge_time_known: dated.length,
    link_gaps: rows.filter((row) => row.link_gap).length, maturity,
  };
}
