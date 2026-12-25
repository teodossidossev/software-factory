// The MR text step of MR preparation: the MR text turn's launch in the job's session (and its
// resend when the guard asks for new text), the validation of the draft the turn wrote, the
// workspace's checks composed into it (### Checks, in the section the job's form says) and the choice
// between the factory's draft and the text the user saved on the Merge request screen. Each send is one mr_text
// attempt (src/execution/delivery-effects.ts), opened just before the prompt goes and settled once:
// at its validation (before a resend or the commit), at a stop for the user before it (the turn's
// failure, a question, the last review's stop, the guard's own error), or when it is cancelled (the
// session retired: ControlPart.endSession and stop). Only under the operation lock.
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

// A draft that ends with a stop for the user before it was validated: a question, the last
// review's stop, a cancellation (the session retired, a send that replaced it), or MR preparation
// failing inside the factory (mr_failed) before its validation.
export const HUMAN_STOP: DeliveryOutcome = { status: 'needs_human', reason: 'human stop' };

// Whether the MR text is the user's: mr-factory.md exists and its message is not mr.md's.
export function editedText(factory: string | undefined, text: string | undefined): boolean {
  return factory !== undefined && text !== undefined && !sameMessage(mrMessage(factory), mrMessage(text));
}

// What the MR text turn of a preparation is given (MrPart.prepareMr); guardTurns: the guard's rewrites
// already spent, for the replay of a turn a usage limit cut (src/execution/mr-limit.ts; absent: 0).
// targetCommit: named in the prompt only for a job without a target_commit of its own.
export interface MrTurn {
  targetRef: string;
  targetCommit: string;
  attempt: number;
  previousError: string | undefined;
  guardTurns?: number;
}

// What the validation of a draft found: a draft that breaks the rules (invalid, the masked message
// of mr_text_invalid and the like); a guard hit sent back for new text (rewrite) or, after the last
// turn it allows, a stop (refused); or the MR text to commit (valid): the user's own saved text when
// it passes the rules, else the factory's, each with the workspace's ### Checks where the job's form
// has a place for them (a template of the workspace's own may have none).
export type MrTextDraft =
  | { kind: 'invalid'; code: string; message: string }
  | { kind: 'rewrite' }
  | { kind: 'refused'; message: string }
  | { kind: 'valid'; text: string; factoryText: string; userText: string | undefined; saved: string | undefined; usersOwn: boolean };

// What the MR text step uses: the job store, the live sessions, the Handbook, and the job's session.
export interface MrTextStepPorts {
  readonly store: JobStorePort;
  readonly sessions: LivePort;
  readonly settings: SettingsPort;
  // The job's Implementer session, started when it has none (TurnsPart.session).
  session(job: Job, workspace: Workspace): ImplementerSession;
  // A workflow job's budget admission of a guard rewrite's turn (its earlier drafts counted): false
  // when refused, its stop published (src/execution/workflow-stock-launch.ts's admittedLaunch).
  admit?(job: Job): Promise<boolean>;
}

// A send not settled yet: the job and iteration it began on, and its attempt.
interface Draft {
  origin: DeliveryOrigin;
  attempt: DeliveryAttempt;
}

// A line of ### Checks and the kind of the record it comes from.
interface CheckLine {
  line: string;
  kind: 'tests' | 'e2e';
}

// The job's key in the live sessions and the open sends: "<workspace>/<ticket>".
const keyOf = (job: Pick<Job, 'workspace' | 'ticket'>): string => `${job.workspace}/${job.ticket}`;

export class MrTextStep {
  readonly #ports: MrTextStepPorts;
  // The sends not settled yet, by "<workspace>/<ticket>": at most one per job.
  readonly #pending = new Map<string, Draft>();

  constructor(ports: MrTextStepPorts) {
    this.#ports = ports;
  }

  // The MR text turn, in the job's session; a quick fix's is given the job's MR text, to keep but
  // where the fix makes it wrong (null: it could not be read, and the turn is told so). Its inputs
  // stay on the live session (Live.mr), which a park on a usage limit saves for the replay.
  async launch(job: Job, workspace: Workspace, turn: MrTurn): Promise<void> {
    const prompt = await this.#prompt(job, turn);
    const session = this.#ports.session(job, workspace);
    this.#ports.sessions.live.get(keyOf(job))!.mr = {
      targetRef: turn.targetRef, ...(turn.guardTurns !== undefined ? { guardTurns: turn.guardTurns } : {}), ...(turn.previousError !== undefined ? { previousError: turn.previousError } : {}),
    };
    await this.#send(job, session, prompt);
  }

  // The MR text turn's prompt, the same for its launch, a guard rewrite and a replay after a usage
  // limit: a quick fix's carries the job's MR text (null: it could not be read). The target is the
  // job's own: the test step may have read a newer one after the caller fixed the turn's. The form of the
  // text is the one the job's workflow froze (mrForm), which the validation checks it against. The prompt
  // names the checks that ran, wherever the text lists them; records of the iteration that cannot be read
  // are logged and leave that out.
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

  // The ### Checks lines of the job's iteration, each with its kind: the workspace's test run, then its
  // e2e run, each whose record exists.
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

  // A send as one attempt, opened just before the prompt goes. A draft of the job still open (none
  // on the classic path: each is settled before the next send) ends first as a human stop.
  async #send(job: Job, session: ImplementerSession, prompt: string): Promise<void> {
    await this.settle(job, HUMAN_STOP);
    this.#pending.set(keyOf(job), { origin: { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, iteration: job.iteration }, attempt: openAttempt() });
    session.send(prompt, DENIED_TOOLS);
  }

  // Whether a send of the job waits for its settlement.
  pending(job: Pick<Job, 'workspace' | 'ticket'>): boolean {
    return this.#pending.has(keyOf(job));
  }

  // Settles the job's open send, once, with outcome (settleDelivery); none open: nothing.
  async settle(job: Pick<Job, 'workspace' | 'ticket'>, outcome: DeliveryOutcome): Promise<void> {
    const key = keyOf(job);
    const draft = this.#pending.get(key);
    if (draft === undefined) {
      return;
    }
    this.#pending.delete(key);
    await settleDelivery(this.#ports.store.jobs, draft.origin, 'mr_text', draft.attempt, outcome);
  }

  // The job's open send ends as a human stop (MrPart.cancelMrText).
  cancel(workspace: string, ticket: string): Promise<void> {
    return this.settle({ workspace, ticket }, HUMAN_STOP);
  }

  // The MR text the user saved: mr.md when mr-factory.md exists and differs from it; undefined when
  // the text was never edited or is the factory's again.
  async #userMrText(job: Job): Promise<string | undefined> {
    const factory = await this.#ports.store.jobs.readMrFactoryText(job.workspace, job.ticket);
    const text = await this.#ports.store.jobs.readMrText(job.workspace, job.ticket);
    return editedText(factory, text) ? text : undefined;
  }

  // The draft the turn wrote in the worktree, validated and settled (MrTextDraft). The workspace's
  // test and e2e runs of this iteration, each whose record exists, go in as ### Checks of the section
  // the job's form says, if it says one (MrForm.checks); the lines the factory added lose every
  // guard term (the Implementer's own lines are its to reword).
  // The user's own saved text stays the MR text unless it fails the rules (then the factory's new
  // text is committed and approve refuses until it is saved valid or reset); it gets the factory's
  // ### Checks too, and is checked by the guard at the push. The factory's text is checked here: a
  // hit sends the turn back for new text until GUARD_MAX_MR_TURNS, then stops.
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
        live.mr = { ...live.mr, targetRef, guardTurns: turns + 1, previousError };
        const current = { ...job, mr_attempts: job.mr_attempts + 1 };
        await jobs.write(current);
        if (this.#ports.admit !== undefined && !(await this.#ports.admit(current))) {
          return { kind: 'rewrite' }; // refused past the budget: no new turn, the budget stop is published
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
    return { kind: 'valid', text: usersOwn ? userText : factoryText, factoryText, userText, saved, usersOwn };
  }
}
