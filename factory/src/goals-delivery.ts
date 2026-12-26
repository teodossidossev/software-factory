// Counts human review findings and linked bugs for each Task's first landing.
// Match findings and bug links to the run and its landing so another run cannot inflate the totals.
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

export type TicketFindings = { state: 'covered'; mr_key: string; roots: string[] } | { state: 'pending' | 'gap' };

export interface TicketBugs {
  merged_at: string | null;
  known: number;
  link_gap: boolean;
}

// A missing record stays pending until archive. A record for a different landing is a gap.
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

// Count reports after the host merge time through the end of the 720-hour window.
// An unreadable or malformed links file is a gap. A missing file contributes zero links.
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

// Count a root once per merge request even if more than one Task points to it.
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

// An open reporting window makes the week immature even if other merge times are missing.
export function weekBugs(rows: readonly TicketBugs[], generatedAt: Date): GoalsLinkedBugs {
  const dated = rows.filter((row) => row.merged_at !== null);
  const open = dated.some((row) => Date.parse(row.merged_at!) + BUG_WINDOW_MS > generatedAt.getTime());
  const maturity = open ? 'immature' : rows.length === 0 || dated.length < rows.length ? 'unknown' : 'mature';
  return {
    known: rows.reduce((total, row) => total + row.known, 0), merge_time_known: dated.length,
    link_gaps: rows.filter((row) => row.link_gap).length, maturity,
  };
}
