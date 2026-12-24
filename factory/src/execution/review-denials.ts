// The denials and the redaction of a reading session in the job's worktree: a review, the gate, the
// simplification pass (src/execution/reviews.ts) and a workspace's own step (src/execution/own-step.ts).
import type { Job } from '../jobs.js';
import { Redactor } from '../redact.js';
import { type DenialScope, type PathDenials, pathDenials } from '../sandbox-denials.js';
import { factoryTokens } from '../secrets.js';
import type { SettingsPort } from './ports.js';

// The denial scope of a review, simplification, gate or own step's session in the job's worktree.
export async function denialScope(settings: SettingsPort, job: Job, worktree: string): Promise<DenialScope> {
  const { config } = settings;
  const workspace = await settings.resolve(job.workspace);
  return { session: 'job', workspace: job.workspace, checkout: workspace.workCheckout, worktree, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot };
}

// The path denials of a review, simplification or own step's session in the job's worktree, built
// as each session starts, for its own temporary folder.
export async function sessionDenials(settings: SettingsPort, job: Job, worktree: string, sessionTmp: string): Promise<PathDenials> {
  return pathDenials({ ...(await denialScope(settings, job, worktree)), sessionTmp });
}

// The Redactor of a reviewer's run in the job's worktree, with the dashboard and MCP tokens as
// literal secrets; a token file that is missing or unreadable adds none.
export async function reviewRedactor(settings: SettingsPort, job: Job): Promise<Redactor> {
  return new Redactor({ cwd: job.worktree ?? '', secrets: await factoryTokens(settings.config) });
}
