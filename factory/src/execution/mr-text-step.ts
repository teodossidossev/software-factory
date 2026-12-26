// The MR text step tracks each draft as one delivery attempt under the operation lock.
// Settle it before a replacement send, a commit, or a stop that ends the turn.
import { GUARD_MAX_MR_TURNS, guardMessage, type GuardTerm, maskedMrTextFailure, MAX_GUARD_MESSAGE, redactAdded, scanMrText } from '../guard.js';
import type { Job } from '../jobs.js';
import { mrMessage, mrTextProblem, readMrText, sameMessage, withChecks } from '../mr.js';
import { mrPrompt } from '../prompts.js';
import type { Workspace } from '../registry.js';
import type { DeliveryOutcome } from '../review-results.js';
import { DENIED_TOOLS } from '../rules.js';
import type { ImplementerSession } from '../session.js';
import { checksLine } from '../test-command.js';
import { type DeliveryAttempt, type DeliveryOrigin, openAttempt, settleDelivery } from './delivery-effects.js';
import type { JobStorePort, LivePort, SettingsPort } from './ports.js';
import type { Live } from './shared.js';
import { mrForm } from './workflow-step-model.js';

// A stop before validation can settle the draft without counting a delivery failure.
export const HUMAN_STOP: DeliveryOutcome = { status: 'needs_human', reason: 'human stop' };

// Compare the messages in mr-factory.md and mr.md. Both files must exist to detect an edit.
export function editedText(factory: string | undefined, text: string | undefined): boolean {
  return factory !== undefined && text !== undefined && !sameMessage(mrMessage(factory), mrMessage(text));
}

export interface MrTurn {
  targetRef: string;
  targetCommit: string;
  attempt: number;
  previousError: string | undefined;
}

export type MrTextDraft =
  | { kind: 'invalid'; code: string; message: string }
  | { kind: 'rewrite' }
  | { kind: 'refused'; message: string }
  | { kind: 'valid'; text: string; factoryText: string; userText: string | undefined; saved: string | undefined; usersOwn: boolean };

export interface MrTextStepPorts {
  readonly store: JobStorePort;
  readonly sessions: LivePort;
  readonly settings: SettingsPort;
  // Start a session if the job has none.
  session(job: Job, workspace: Workspace): ImplementerSession;
  // Admission counts earlier drafts and publishes the stop if the rewrite is refused.
  admit?(job: Job): Promise<boolean>;
}

interface Draft {
  origin: DeliveryOrigin;
  attempt: DeliveryAttempt;
}

interface CheckLine {
  line: string;
  kind: 'tests' | 'e2e';
}

const keyOf = (job: Pick<Job, 'workspace' | 'ticket'>): string => `${job.workspace}/${job.ticket}`;

export class MrTextStep {
  readonly #ports: MrTextStepPorts;
  readonly #pending = new Map<string, Draft>();

  constructor(ports: MrTextStepPorts) {
    this.#ports = ports;
  }

  async launch(job: Job, workspace: Workspace, turn: MrTurn): Promise<void> {
    const prompt = await this.#prompt(job, turn);
    const session = this.#ports.session(job, workspace);
    this.#ports.sessions.live.get(keyOf(job))!.mr = { targetRef: turn.targetRef };
    await this.#send(job, session, prompt);
  }

  // Prefer the job's target commit because tests may have updated it after the turn was prepared.
  // For a quick fix, null tells the writer to start over because the saved text could not be read.
  async #prompt(job: Job, turn: MrTurn): Promise<string> {
    const mrText = job.quick_fix === undefined ? undefined : await this.#ports.store.jobs.readMrText(job.workspace, job.ticket).catch((error: unknown) => {
      console.error(error);
      return null;
    });
    const checks = await this.#checks(job).catch((error: unknown) => {
      console.error(`${keyOf(job)}: the records of the checks cannot be read, so the prompt for the MR text does not name them:`, error);
      return [];
    });
    return mrPrompt({
      ticket: job.ticket, branch: job.branch, targetRef: turn.targetRef, targetCommit: job.target_commit ?? turn.targetCommit, attempt: turn.attempt,
      previousError: turn.previousError, handbook: this.#ports.settings.handbook, mrText, form: await mrForm(this.#ports, job), checks: checks.map((check) => check.line),
    });
  }

  async #checks(job: Job): Promise<CheckLine[]> {
    const lines: CheckLine[] = [];
    for (const kind of ['tests', 'e2e'] as const) {
      const record = await this.#ports.store.jobs.readTests(job.workspace, job.ticket, job.iteration, kind);
      if (record !== undefined) {
        lines.push({ line: checksLine(record, kind), kind });
      }
    }
    return lines;
  }

  // Settle any open draft before replacing it.
  async #send(job: Job, session: ImplementerSession, prompt: string): Promise<void> {
    await this.settle(job, HUMAN_STOP);
    this.#pending.set(keyOf(job), { origin: { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, iteration: job.iteration }, attempt: openAttempt() });
    session.send(prompt, DENIED_TOOLS);
  }

  pending(job: Pick<Job, 'workspace' | 'ticket'>): boolean {
    return this.#pending.has(keyOf(job));
  }

  async settle(job: Pick<Job, 'workspace' | 'ticket'>, outcome: DeliveryOutcome): Promise<void> {
    const key = keyOf(job);
    const draft = this.#pending.get(key);
    if (draft === undefined) {
      return;
    }
    this.#pending.delete(key);
    await settleDelivery(this.#ports.store.jobs, draft.origin, 'mr_text', draft.attempt, outcome);
  }

  cancel(workspace: string, ticket: string): Promise<void> {
    return this.settle({ workspace, ticket }, HUMAN_STOP);
  }

  async #userMrText(job: Job): Promise<string | undefined> {
    const factory = await this.#ports.store.jobs.readMrFactoryText(job.workspace, job.ticket);
    const text = await this.#ports.store.jobs.readMrText(job.workspace, job.ticket);
    return editedText(factory, text) ? text : undefined;
  }

  // Redact guard matches in added check lines. User edits that pass validation go to
  // the push guard. Invalid user edits stay saved for the user to correct or reset.
  async validate(job: Job, live: Live, terms: GuardTerm[], product: boolean): Promise<MrTextDraft> {
    const { jobs } = this.#ports.store;
    const cwd = live.cwd;
    const form = await mrForm(this.#ports, job);
    const written = await readMrText(cwd, job.ticket, product, form);
    if (!written.ok) {
      await this.settle(job, { status: 'fail', reason: 'invalid draft' });
      return { kind: 'invalid', code: written.code, message: await maskedMrTextFailure(cwd, job.ticket, written, terms, product, form) };
    }
    const checks = await this.#checks(job);
    const checked = (text: string): string => (checks.length === 0 || form.checks === null ? text : withChecks(text, form.checks, checks.map((check) => check.line), job.iteration, checks.map((check) => check.kind)));
    const factoryText = redactAdded(checked(written.text), written.text, terms);
    const saved = await this.#userMrText(job);
    const userText = saved === undefined ? undefined : redactAdded(checked(saved), saved, terms);
    const usersOwn = userText !== undefined && mrTextProblem(job.ticket, userText, false, form) === undefined;
    const hits = usersOwn ? [] : scanMrText(factoryText, terms);
    if (hits.length > 0) {
      const turns = live.mr?.guardTurns ?? 0;
      if (turns < GUARD_MAX_MR_TURNS) {
        await this.settle(job, { status: 'fail', reason: 'guard refused' });
        const targetRef = live.mr?.targetRef ?? job.base;
        const previousError = `The guard found text that must not be published in this repository in your MR text: ${guardMessage(hits, terms)}. Write the MR text again without it.`;
        live.mr = { ...live.mr, targetRef, guardTurns: turns + 1 };
        const current = { ...job, mr_attempts: job.mr_attempts + 1 };
        await jobs.write(current);
        if (this.#ports.admit !== undefined && !(await this.#ports.admit(current))) {
          return { kind: 'rewrite' }; // Admission published the stop.
        }
        await this.#send(current, live.session, await this.#prompt(current, { targetRef, targetCommit: job.target_commit!, attempt: current.mr_attempts, previousError }));
        return { kind: 'rewrite' };
      }
      await this.settle(job, { status: 'needs_human', reason: 'guard refused' });
      return {
        kind: 'refused',
        message: `The guard found text that must not be published in this repository in the MR text, after ${turns + 1} MR text turns: ${guardMessage(hits, terms)}. Tell the Implementer how to word it (sf say; its iteration is reviewed again), or run sf retry for new MR text turns.`.slice(0, MAX_GUARD_MESSAGE),
      };
    }
    await this.settle(job, { status: 'pass', reason: null });
    // Use factory text for the commit if saved edits are invalid. Approval still checks the edits.
    return { kind: 'valid', text: usersOwn ? userText : factoryText, factoryText, userText, saved, usersOwn };
  }
}
