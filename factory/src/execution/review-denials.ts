// Sandbox denial scopes and redaction for sessions that read the job's worktree.
import type { Job } from '../jobs.js';
import { Redactor } from '../redact.js';
import { type DenialScope, type PathDenials, pathDenials } from '../sandbox-denials.js';
import { factoryTokens } from '../secrets.js';
import type { SettingsPort } from './ports.js';

export async function denialScope(settings: SettingsPort, job: Job, worktree: string): Promise<DenialScope> {
  const { config } = settings;
  const workspace = await settings.resolve(job.workspace);
  return { session: 'job', workspace: job.workspace, checkout: workspace.workCheckout, worktree, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot };
}

export async function sessionDenials(settings: SettingsPort, job: Job, worktree: string, sessionTmp: string): Promise<PathDenials> {
  return pathDenials({ ...(await denialScope(settings, job, worktree)), sessionTmp });
}

// Missing or unreadable token files contribute no secrets.
export async function reviewRedactor(settings: SettingsPort, job: Job): Promise<Redactor> {
  return new Redactor({ cwd: job.worktree ?? '', secrets: await factoryTokens(settings.config) });
}
