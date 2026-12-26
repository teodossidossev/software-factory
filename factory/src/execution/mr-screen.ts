// Serves and edits the Merge request screen. Keep the saved MR text and the prepared
// commit message in sync.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { hhmm, samePath } from './mr-step-helpers.js';
import { checkBranchCommit } from './workflow-design-proof.js';
import { FactoryError } from '../errors.js';
import type { ForgeKind } from '../forge.js';
import { runGit } from '../git.js';
import { type GuardTerm, maskedMrTextProblem, maskTerms } from '../guard.js';
import { type Job, now } from '../jobs.js';
import { branchesOnOrigin, commitMessage, gitFailure, messageText, mrMessage, mrProblems, mrTextProblem, originUrl, parseOrigin, PROTECTED_BRANCHES, sameMessage, validBranchName, worktreesOn } from '../mr.js';
import { mrNotes } from '../mr-notes.js';
import { type MrForm, shownTitle, titleRule, titleTypes } from '../mr-form.js';
import { MANUAL_CLAIM, MAX_HEADER_CHARS } from '../rules.js';
import type { Workspace } from '../registry.js';
import { type JobStorePort, type LockPort, lockedJob, type SettingsPort } from './ports.js';
import type { MrContent, MrInput, MrSaved, MrView } from './dto.js';
import { cutOffError } from './errors.js';
import { exists } from './shared.js';
import { branchTip, changedMr, mrChangeDone, type PushRequest, settleMrChange } from './delivery-effects.js';
import { checkLandingFence } from './auto-land.js';
import { editedText } from './mr-text-step.js';
import { pushTerms } from './mr-guards.js';
import { refuseOldRun } from './workflow-dispatch.js';
import { mrForm } from './workflow-step-model.js';

const MR_PUSH_CODES: readonly string[] = ['mr_push_failed', 'mr_push_protected'];

const MR_READONLY = {
  pushed: 'The MR text is read-only now.',
  handed_over: 'The branch is in your checkout. Take it back to edit the MR text.',
  other: 'The MR text can be edited when the job waits for your review.',
} as const;

const FIELD_FIXED = {
  pushed: 'Fixed after the first push.',
  handed_over: 'The branch is in your checkout.',
} as const;

export interface MrScreenHost {
  settled(workspaceName: string, ticket: string): Promise<void>;
  commitToSend(job: Job, checkout: string, request: PushRequest): Promise<string | undefined>;
  mergeRequestHost(workspaceName: string): Promise<{ host: ForgeKind | null; reason: string | null }>;
}

export class MrScreen {
  readonly #store: JobStorePort;
  readonly #locks: LockPort;
  readonly #settings: SettingsPort;
  readonly #host: MrScreenHost;

  constructor(store: JobStorePort, locks: LockPort, settings: SettingsPort, host: MrScreenHost) {
    this.#store = store;
    this.#locks = locks;
    this.#settings = settings;
    this.#host = host;
  }

  // The view reads local Git state. It leaves checks against origin to Save.
  async mergeRequestView(workspaceName: string, ticket: string): Promise<MrView | undefined> {
    const job = await this.#store.job(workspaceName, ticket);
    const text = await this.#store.jobs.readMrText(workspaceName, ticket);
    if (text === undefined) {
      return undefined;
    }
    const factoryText = await this.#store.jobs.readMrFactoryText(workspaceName, ticket);
    const message = mrMessage(text);
    const factory = factoryText === undefined ? message : mrMessage(factoryText);
    const edited = editedText(factoryText, text);
    const events = await this.#mrEvents(job);
    const form = await this.#form(job);
    const title = titleRule(form.title, ticket);
    const editable = this.#mrEditable(job);
    const pushed = job.state === 'pushed';
    // The page disables the branch and base fields whenever the whole form is read-only.
    const fixed = pushed || job.mr !== null ? 'pushed' : job.state === 'handed_over' ? 'handed_over' : undefined;
    let readonly: string | null = null;
    if (pushed) {
      readonly = `${events.pushed_at !== null ? `Pushed at ${hhmm(events.pushed_at)}. ` : ''}${MR_READONLY.pushed}`;
    } else if (!editable) {
      readonly = job.state === 'handed_over' ? MR_READONLY.handed_over : MR_READONLY.other;
    }
    let checkout: string | undefined;
    try {
      checkout = (await this.#settings.resolve(workspaceName)).workCheckout;
    } catch (error) {
      if (!(error instanceof FactoryError)) {
        throw error;
      }
    }
    const sha = job.state === 'handed_over' ? job.handover?.saved ?? null : job.prepared_commit;
    const commit = checkout === undefined || sha === null ? undefined : await commitMessage(checkout, sha);
    const url = checkout === undefined ? undefined : await originUrl(checkout);
    return {
      title: message.title, body: message.body, factory, edited,
      edited_at: edited ? events.saved_at : null,
      factory_new_at: events.factory_new_at,
      branch: job.branch, base: job.base,
      branch_editable: fixed === undefined, branch_reason: fixed === undefined ? null : FIELD_FIXED[fixed],
      base_editable: fixed === undefined, base_reason: fixed === undefined ? null : FIELD_FIXED[fixed],
      problems: await this.#shownProblems(job, message, form),
      pushed, pushed_at: events.pushed_at, editable, readonly_reason: readonly,
      target: { host: (await this.#host.mergeRequestHost(workspaceName)).host, repository: (url === undefined ? undefined : parseOrigin(url)?.path) ?? null },
      rules: {
        title: { source: title.source, flags: title.flags, shown: shownTitle(form.title, ticket) },
        commit_types: titleTypes(form.title), max_header_chars: MAX_HEADER_CHARS, required_headings: [...form.headings], exact_headings: form.template !== null,
        manual_claim: { source: MANUAL_CLAIM.source, flags: MANUAL_CLAIM.flags },
      },
      commit: commit ?? null,
      commit_differs: commit !== undefined && !sameMessage(commit, message),
      push_commit: checkout === undefined ? null : (await this.#host.commitToSend(job, checkout, { kind: 'approve', asIs: true }).catch(() => undefined)) ?? null,
      notes: await mrNotes(this.#store.jobs, job),
    };
  }

  #form(job: Job): Promise<MrForm> {
    return mrForm({ store: this.#store, settings: this.#settings }, job);
  }

  // Validate the original text, then mask terms before shortening quotes so fragments cannot leak.
  // If masking changes the fields that fail or terms cannot be read, omit the quotes.
  async #shownProblems(job: Job, message: MrContent, form: MrForm): Promise<MrView['problems']> {
    const problems = mrProblems(job.ticket, message, job.branch, job.base, form);
    if (problems.length === 0) return problems;
    let terms: GuardTerm[] | undefined;
    try {
      terms = await pushTerms(this.#settings, await this.#settings.resolve(job.workspace));
    } catch (error) {
      if (!(error instanceof FactoryError)) {
        throw error;
      }
    }
    const masked = terms === undefined ? undefined : mrProblems(job.ticket, { title: maskTerms(message.title, terms), body: maskTerms(message.body, terms) }, job.branch, job.base, form);
    if (terms !== undefined && masked !== undefined && masked.length === problems.length && masked.every((problem, index) => problem.field === problems[index]!.field)) {
      return masked.map((problem) => ({ field: problem.field, message: maskTerms(problem.message, terms) }));
    }
    return problems.map((problem) => (problem.message.includes('"') ? { field: problem.field, message: `The ${problem.field} does not pass the rules.` } : problem));
  }

  async #mrEvents(job: Job): Promise<{ saved_at: string | null; factory_new_at: string | null; pushed_at: string | null }> {
    const found = { saved_at: null as string | null, factory_new_at: null as string | null, pushed_at: null as string | null };
    let stream;
    try {
      stream = createReadStream(this.#store.jobs.eventsPath(job.workspace, job.ticket), { encoding: 'utf8' });
      for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
        if (!line.includes('"mr_edited"') && !line.includes('"pushed"')) {
          continue;
        }
        let record: Record<string, unknown>;
        try {
          record = JSON.parse(line) as Record<string, unknown>;
        } catch { // Skip lines that are not valid JSON.
          continue;
        }
        const ts = typeof record.ts === 'string' ? record.ts : null;
        if (record.type === 'mr_edited') {
          if (record.action === 'factory_new') {
            found.factory_new_at = ts;
          } else {
            found.saved_at = record.action === 'saved' ? ts : null;
            found.factory_new_at = null;
          }
        } else if (typeof record.state === 'object' && record.state !== null && (record.state as { to?: unknown }).to === 'pushed') {
          found.pushed_at = ts;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    } finally {
      stream?.destroy();
    }
    return found;
  }

  #mrEditable(job: Job): boolean {
    return job.state === 'ready_for_human_review' || (job.state === 'needs_human' && job.prepared_commit !== null && MR_PUSH_CODES.includes(job.error?.code ?? ''));
  }

  // Old runs can display their MR text but cannot Save or Reset.
  #checkMrEditable(job: Job, command: string): void {
    refuseOldRun(job);
    if (job.handover !== undefined && job.handover.step !== null) throw cutOffError(job, job.handover.step);
    if (!this.#mrEditable(job)) throw new FactoryError('invalid_state', `${command} needs ready_for_human_review, or needs_human after a failed push; the job is ${job.state}.`);
  }

  // Recheck editability after the runner settles because it may have changed the job.
  // Save the original text to mr-factory.md before replacing mr.md so Reset can restore it.
  saveMr(workspaceName: string, ticket: string, input: MrInput): Promise<MrSaved> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      this.#checkMrEditable(await this.#store.job(workspaceName, ticket), 'Save');
      await checkLandingFence(this.#settings.config.stateDir, workspaceName, ticket);
      await this.#host.settled(workspaceName, ticket);
      const job = await this.#store.job(workspaceName, ticket);
      this.#checkMrEditable(job, 'Save');
      const current = await this.#store.jobs.readMrText(workspaceName, ticket);
      if (current === undefined) {
        throw new FactoryError('mr_text_missing', `The job ${workspaceName}/${ticket} has no MR text yet.`);
      }
      if (/[\r\n]/.test(input.title)) {
        throw new FactoryError('mr_text_invalid', 'The MR title must be one line.');
      }
      const message = mrMessage(messageText({ title: input.title, body: input.body }));
      const text = messageText(message);
      const form = await this.#form(job);
      if (mrTextProblem(ticket, text, false, form) !== undefined) {
        // Mask terms before shortening any quote so fragments cannot leak.
        const terms = await pushTerms(this.#settings, await this.#settings.resolve(workspaceName));
        throw new FactoryError('mr_text_invalid', maskTerms(`The MR text is invalid: ${maskedMrTextProblem(ticket, text, terms, false, form)!}.`, terms));
      }
      const saved = await this.#applyMr(job, message, input.branch ?? job.branch, input.base ?? job.base);
      if ((await this.#store.jobs.readMrFactoryText(workspaceName, ticket)) === undefined) {
        await this.#store.jobs.writeMrFactoryText(workspaceName, ticket, current);
      }
      await this.#store.jobs.writeMrText(workspaceName, ticket, text);
      return this.#mrApplied(saved, 'saved', job);
    });
  }

  resetMr(workspaceName: string, ticket: string): Promise<MrSaved> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      this.#checkMrEditable(await this.#store.job(workspaceName, ticket), 'Reset');
      await checkLandingFence(this.#settings.config.stateDir, workspaceName, ticket);
      await this.#host.settled(workspaceName, ticket);
      const job = await this.#store.job(workspaceName, ticket);
      this.#checkMrEditable(job, 'Reset');
      const factory = await this.#store.jobs.readMrFactoryText(workspaceName, ticket);
      const current = await this.#store.jobs.readMrText(workspaceName, ticket);
      if (factory === undefined || !editedText(factory, current)) {
        throw new FactoryError('invalid_state', "The MR text is already the factory's.");
      }
      const saved = await this.#applyMr(job, mrMessage(factory), job.branch, job.base);
      await this.#store.jobs.writeMrText(workspaceName, ticket, factory);
      return this.#mrApplied(saved, 'reset', job);
    });
  }

  async #mrApplied(job: Job, action: 'saved' | 'reset', before: Job): Promise<MrSaved> {
    // Keep the rollback record until job.json names the edited commit and branch.
    await this.#store.jobs.write(job);
    await mrChangeDone(this.#store.jobs, job);
    await this.#store.jobs.appendEvent(job.workspace, job.ticket, {
      ts: now(), iteration: job.iteration, type: 'mr_edited', action,
      ...(job.branch !== before.branch ? { branch: job.branch } : {}), ...(job.base !== before.base ? { base: job.base } : {}),
    });
    const edited = editedText(await this.#store.jobs.readMrFactoryText(job.workspace, job.ticket), await this.#store.jobs.readMrText(job.workspace, job.ticket));
    return { state: job.state, branch: job.branch, base: job.base, edited, prepared_commit: job.prepared_commit };
  }

  // Under the Git lock, undo an interrupted edit recorded for this run and prepared commit.
  // Carry the design proof to the rewritten commit before renaming. On rollback, leave a
  // branch tip someone else changed in place.
  async #applyMr(job: Job, message: MrContent, branch: string, base: string): Promise<Job> {
    const checkout = (await this.#settings.resolve(job.workspace)).workCheckout;
    return this.#locks.gitLocked(job.workspace, async () => {
      await settleMrChange(this.#store.jobs, job, checkout);
      if (branch !== job.branch) {
        await this.#checkRename(job, checkout, branch, base);
      }
      if (base !== job.base) {
        await this.#checkBase(job, checkout, branch, base);
      }
      const prepared = job.prepared_commit;
      // Check the branch tip's design proof so the edited commit cannot inherit stale proof.
      if (prepared !== null) await checkBranchCommit(this.#store.jobs, job, checkout);
      const tip = await branchTip(checkout, job);
      const commit = prepared === null ? undefined : await commitMessage(checkout, prepared);
      const rewrite = prepared !== null && (commit === undefined || !sameMessage(commit, message));
      const worktree = job.worktree;
      if (rewrite) {
        if (worktree === null || !(await exists(worktree))) {
          throw new FactoryError('invalid_state', "The job's worktree is gone; the commit message cannot be changed.");
        }
        const head = (await runGit(worktree, ['symbolic-ref', '-q', 'HEAD'])).stdout.toString('utf8').trim();
        if (tip !== prepared || head !== `refs/heads/${job.branch}`) {
          throw new FactoryError('branch_changed', `The tip of ${job.branch} is ${tip === undefined ? 'missing' : tip.slice(0, 12)}, not the prepared ${prepared.slice(0, 12)}${head !== `refs/heads/${job.branch}` ? ", or the job's worktree is not on it" : ''}: it was edited by hand. The commit message cannot be changed; push it as it is or restart the job.`);
        }
      }
      return { ...(await changedMr(this.#store.jobs, job, checkout, rewrite ? message : undefined, branch)), base };
    });
  }

  async #checkRename(job: Job, checkout: string, branch: string, base: string): Promise<void> {
    const refuse = (why: string): FactoryError => new FactoryError('branch_locked', `The branch cannot be renamed to ${branch}: ${why}.`);
    if (job.state === 'pushed' || job.state === 'handed_over' || job.mr !== null) {
      throw refuse(`${job.branch} is fixed after the first push`);
    }
    if (!(await validBranchName(checkout, branch))) {
      throw refuse('it is not a valid branch name');
    }
    if (PROTECTED_BRANCHES.includes(branch) || branch === base) {
      throw refuse(`nothing is pushed to main, master or the base branch (${base}) directly`);
    }
    if ((await runGit(checkout, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0) {
      throw refuse('a branch of that name exists in the checkout');
    }
    const others: string[] = [];
    for (const path of await worktreesOn(checkout, job.branch)) {
      if (!(await samePath(path, job.worktree))) {
        others.push(path);
      }
    }
    if (others.length > 0) {
      throw refuse(`${job.branch} is checked out in ${others.join(', ')}`);
    }
    const onOrigin = await branchesOnOrigin(checkout, [job.branch, branch]);
    if (onOrigin.has(job.branch)) {
      throw refuse(`${job.branch} is already on origin; it is fixed after the first push`);
    }
    if (onOrigin.has(branch)) {
      throw refuse('a branch of that name exists on origin');
    }
  }

  // The new base must contain the saved target commit because Save does not rebase the change.
  async #checkBase(job: Job, checkout: string, branch: string, base: string): Promise<void> {
    const unrelated = new FactoryError('base_unrelated', `The change was prepared on ${job.base}; restart the job with base ${base} instead.`);
    if (job.state === 'pushed' || job.state === 'handed_over' || job.mr !== null) {
      throw new FactoryError('base_unrelated', `The base is fixed after the push; ${job.branch} was pushed for ${job.base}.`);
    }
    if (base === branch || !(await validBranchName(checkout, base))) {
      throw new FactoryError('base_unrelated', `"${base}" cannot be the base of ${branch}.`);
    }
    if (job.target_commit === null) throw unrelated;
    // A failed push may have updated origin before the connection dropped. Refuse an edit
    // if origin has the branch or cannot be checked.
    if ((await branchesOnOrigin(checkout, [job.branch])).has(job.branch)) {
      throw new FactoryError('base_unrelated', `The base is fixed after the push; ${job.branch} is already on origin for ${job.base}.`);
    }
    const args = ['fetch', '--no-recurse-submodules', 'origin', `refs/heads/${base}`];
    const fetched = await runGit(checkout, args, 1024 * 1024, 60_000);
    if (fetched.code !== 0) {
      throw new FactoryError('base_unrelated', /couldn't find remote ref/i.test(fetched.stderr) ? `The base ${base} does not exist on origin.` : `${gitFailure(args, fetched)}.`);
    }
    if ((await runGit(checkout, ['merge-base', '--is-ancestor', job.target_commit, 'FETCH_HEAD'])).code !== 0) throw unrelated;
  }

  // Compare with the prepared or saved handover commit when its message is available.
  // A push of the user's own handover commits skips this check. Mask guarded terms before
  // shortening any quote so fragments cannot leak.
  async checkMrText(job: Job, workspace: Workspace, checkout: string, commit: string | null): Promise<void> {
    const text = await this.#store.jobs.readMrText(job.workspace, job.ticket);
    if (text === undefined) {
      return;
    }
    const form = await this.#form(job);
    if (mrTextProblem(job.ticket, text, false, form) !== undefined) {
      const terms = await pushTerms(this.#settings, workspace);
      const message = `The MR text is invalid: ${maskedMrTextProblem(job.ticket, text, terms, false, form)!}. Save a valid text, or reset it to the factory's, on the Merge request screen.`;
      throw new FactoryError('mr_text_invalid', maskTerms(message, terms));
    }
    const message = commit === null ? undefined : await commitMessage(checkout, commit);
    if (message !== undefined && !sameMessage(message, mrMessage(text))) {
      throw new FactoryError('mr_text_invalid', `The MR text differs from the message of the prepared commit ${commit!.slice(0, 12)}, which the push would carry: save the text or reset it on the Merge request screen.`);
    }
  }
}
