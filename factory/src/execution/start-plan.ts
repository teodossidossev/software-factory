// The plan StartPart reads from the Task file before claiming a job.
import type { TaskPoints } from '../jobs.js';
import type {
  TaskFixSession,
  TaskReview,
} from '../task-file.js';

// The ticket a job builds on (src/builds-on.ts) and the prepared commit of its job the job starts from; commit null when
// that ticket is merged (the job starts from its base); ticket null without builds_on.
export interface BuildsOnStart {
  ticket: string | null;
  commit: string | null;
}

// What a start reads from the Task file: the job's base, continues, builds_on and branch, its review and fix_session keys,
// whether it is important, its points (taskPoints: invalid_content refuses the start before anything changes) and the Task
// text they were read from, whatever the engine. The workflow snapshot is the claim's (#snapshot), under the engines' lock.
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
