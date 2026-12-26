// Task values read before claiming a job.
import type { TaskPoints } from '../jobs.js';
import type {
  TaskFixSession,
  TaskReview,
} from '../task-file.js';

// A null ticket means no builds_on. A null commit means start from continues or base, including
// when builds_on names a merged ticket.
export interface BuildsOnStart {
  ticket: string | null;
  commit: string | null;
}

export interface Plan {
  base: string;
  continues: string | null;
  buildsOn: BuildsOnStart;
  branch: string;
  content: string;
  review: TaskReview | undefined;
  fixSession: TaskFixSession | undefined;
  important: boolean;
  points: TaskPoints | undefined;
}
