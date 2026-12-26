import type { MergeRequestStatus } from '../forge.js';
import type { Job, JobMr, JobState, PauseStep } from '../jobs.js';
import type { Page } from '../repo-files.js';

export interface CheckResult {
  state: JobState;
  iteration: number;
  branch: string;
  since: string;
  check_after_minutes: number | null;
  error?: { code: string; message: string };
  report?: string;
  patch?: Page;
  mr?: string;
  // Paths are from the last published iteration.
  files?: { sensitive: Array<{ path: string; declared: boolean }>; deleted: string[] };
  // For the last published iteration. The gate can appear if Claude is off or its review
  // is treated as clean after dropped findings are excluded.
  review?: ReviewStatus & { gate?: ReviewStatus };
}

export interface ReviewStatus {
  status: 'running' | 'done' | 'failed' | 'off';
  verdict?: 'clean' | 'fix';
  summary?: string;
}

// lines adds to the state change notification.
export type StateListener = (job: Job, from: JobState | null, lines?: string[]) => void;

// An error can report a failed push or a failure to open the MR after a successful push.
export interface MrOutcome {
  state: JobState;
  branch: string;
  error?: { code: string; message: string };
  title?: string;
  link?: string;
  mr?: JobMr & { reused: boolean };
  // For a handed-over job, message identifies whose commit was pushed.
  message?: string;
}

// found counts open MRs for the branch and base when a job without a record is looked up.
// A lookup with no matches returns a null mr and omits status.
export interface MrStatusOutcome {
  state: JobState;
  branch: string;
  mr: JobMr | null;
  status?: MergeRequestStatus;
  found?: { count: number };
}

export interface MrContent {
  title: string;
  body: string;
}

export interface MrInput {
  title: string;
  body: string;
  branch?: string;
  base?: string;
}

export interface MrView {
  title: string;
  body: string;
  factory: { title: string; body: string };
  edited: boolean;
  edited_at: string | null;
  factory_new_at: string | null;
  branch: string;
  base: string;
  branch_editable: boolean;
  branch_reason: string | null;
  base_editable: boolean;
  base_reason: string | null;
  problems: Array<{ field: 'title' | 'body' | 'branch' | 'base'; message: string }>;
  pushed: boolean;
  pushed_at: string | null;
  editable: boolean;
  readonly_reason: string | null;
  target: { host: string | null; repository: string | null };
  // An empty commit_types means the title form has no {type}.
  // required_headings includes the ## prefix. With exact_headings, only those ## headings
  // may appear, in the listed order.
  rules: {
    title: { source: string; flags: string; shown: string }; commit_types: string[]; max_header_chars: number;
    required_headings: string[]; exact_headings: boolean; manual_claim: { source: string; flags: string };
  };
  commit: { title: string; body: string } | null;
  commit_differs: boolean;
  // Full OID an as-is push would send, using the branch tip or the handed-over source.
  // Null if it cannot be resolved.
  push_commit: string | null;
  // Markdown shown separately from the MR text. Empty when there are no notes.
  notes: string;
}

export interface MrSaved {
  state: JobState;
  branch: string;
  base: string;
  edited: boolean;
  prepared_commit: string | null;
}

export interface Resumed {
  state: JobState;
  iteration: number;
  step: PauseStep | null;
  task_changed: boolean;
}

export interface Retired {
  archived: string;
  branch: string;
  // The workspace could not be resolved, so worktree cleanup was skipped.
  checkout?: 'unavailable';
  // Set for a workflow that ended without a delivery. Archive leaves any remaining worktree and branch.
  completed?: true;
  completion_note?: string;
  // The job counts as having made no worktree and no branch (madeWorktree in jobs.ts). What stands
  // in their place was left.
  nothing_made?: true;
}

// New calls are accepted until the callback settles. The lock stays held until all
// started retirements settle, even if the callback did not await them.
export interface ExclusiveScope {
  // Requires a terminal job. A failed retirement fails the exclusive section.
  // Pass the owning landing's ID when automatic landing holds the ticket.
  retireFinished(workspace: string, ticket: string, landingId?: string): Promise<Retired>;
}
