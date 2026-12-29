// stop-words.js, stop labels for cards and job details, and the words for what an action of a job did.
// The server supplies the canonical code and kind of a stop.
'use strict';

// Null means the job supplied no item list. An empty list means zero items.
const stopCount = (job: JobRow): number | null => (Array.isArray(job.stop?.items) ? job.stop.items.length : null);
const said = (job: JobRow): string => (firstLine(job.error?.message) === '' ? '' : `: ${firstLine(job.error?.message).replace(/\.$/, '')}`);
const resetTime = (job: JobRow): string | null => /resets\s+(.+)$/i.exec(firstLine(job.error?.message))?.[1] ?? null;
const testsEnding = (job: JobRow): string | null => /\((exit -?\d+|timed out after [^)]+)\) on iteration/.exec(firstLine(job.error?.message))?.[1] ?? null;
// An empty availability reason means the server allows Accept.
const unavailableOffer = (job: JobRow, what: string): string => `${retryOn(job) ? 'Retry' : 'send a message'}${job.availability?.accept === '' ? `, or accept without ${what}` : ''}`;
// Use the limit recorded by the job so later settings changes cannot alter the explanation.
const recordedLimit = (job: JobRow): number | null => {
  const found = /SF_GATE_MAX_ROUNDS \((\d+)\)|SF_MAX_ITERATIONS is (\d+)|the workflow's limit of (\d+)|budget of (\d+)/.exec(String(job.error?.message ?? ''));
  return found === null ? null : Number(found[1] ?? found[2] ?? found[3] ?? found[4]);
};

function cardReason(job: JobRow): string {
  const limit = recordedLimit(job);
  switch (job.stop_code) {
    case 'gate_rounds':
      return `The Codex check reached its limit${limit === null ? '' : ` of ${counted(limit, 'fix round')}`} without progress`;
    case 'gate_budget':
      return `The Codex check used up its token budget${limit === null ? '' : ` of ${limit.toLocaleString('en-US')} tokens`}`;
    case 'iteration_limit':
      return `The Fix rounds reached their limit${limit === null ? '' : ` of ${counted(limit, 'round')}`} without progress`;
    case 'escalated':
      return 'The Implementer asks you about findings only you can answer';
    case 'review_disputed':
      return "A reviewer disputes the Implementer's contest of a finding";
    default:
      return 'The fixes keep making new findings';
  }
}

const cardLead = (job: JobRow, clean: boolean): string => `${cardReason(job)}.${clean ? " Claude's review is clean." : ''} ${job.stop_code === 'review_churn'
  ? 'Accept the risk or must fix each, or tell the Implementer what to do.' : 'Tick what should still be fixed; the rest is accepted.'}`;

const batchLabel = (offer: StopFindings, ticked: number, code: string | null | undefined): string => (offer.saved_fix ? 'Apply the saved fix'
  : ticked === 0 && code === 'escalated' ? (offer.earlier_fixes ? 'Accept remaining and apply earlier fixes' : 'Accept all and review again') : `Fix ticked (${ticked})`);
const batchTickOff = (offer: StopFindings, ticked: number, code: string | null | undefined): string => (ticked === 0 && !offer.saved_fix && code !== 'escalated' ? 'tick a finding to fix first.' : '');
const batchNote = (offer: StopFindings): string => (offer.saved_fix ? 'A fix was saved for this stop and has not started yet: apply it as saved to go on.' : 'Unticked findings become accepted risks.');

// Match SETTLE_LABELS in src/stops.ts so buttons and recorded answers use the same words.
const SETTLE_LABELS = { accept: 'Accept risk', fix: 'Must fix' } as const;
const SETTLE_CHOICE = `${SETTLE_LABELS.accept} or ${SETTLE_LABELS.fix}`;

// The server's stop_code selects the label. Its separate stop_kind tells a decision from an error.
const STOPS = {
  decision_requested: {
    reason: 'Waiting for a decision', button: () => 'Decide in the CLI',
    sentence: (job: JobRow) => `Waiting for a decision: sf decision list ${job.workspace} ${job.ticket}. Answer it with sf decision resolve, or abort the job.`,
  },
  simplify_offered: {
    reason: 'Simplification offered', button: () => 'Skip',
    sentence: (job: JobRow) => (stopCount(job) !== null && typeof job.stop?.saves_lines === 'number'
      ? `The simplification pass suggests ${counted(stopCount(job) ?? 0, 'change')} (saves about ${counted(job.stop.saves_lines, 'line')}). Skip here, or run sf simplify.`
      : 'The simplification pass suggests changes. Skip here, or run sf simplify.'),
  },
  escalated: {
    reason: 'Question for you',
    button: (job: JobRow) => (stopCount(job) ? `Answer ${counted(stopCount(job) ?? 0, 'question')}` : 'Answer the questions'),
    sentence: (job: JobRow) => `The Implementer asks you about ${stopCount(job) ? counted(stopCount(job) ?? 0, 'finding') : 'findings'}. Answer each: ${SETTLE_CHOICE}.`,
  },
  review_disputed: {
    reason: 'A reviewer disputes a contest',
    button: (job: JobRow) => (stopCount(job) ? `Settle ${counted(stopCount(job) ?? 0, 'finding')}` : 'Settle the findings'),
    sentence: (job: JobRow) => `A reviewer reopened ${stopCount(job) ? counted(stopCount(job) ?? 0, 'finding') : 'findings'} the Implementer contested. Settle each: ${SETTLE_CHOICE}.`,
  },
  review_churn: {
    reason: 'Fixes keep making findings',
    button: (job: JobRow) => (stopCount(job) ? `Decide ${counted(stopCount(job) ?? 0, 'finding')}` : 'Decide the findings'),
    sentence: (job: JobRow) => `The fixes keep making new findings${stopCount(job) !== null ? ` (${stopCount(job)} open)` : ''}. Accept the change as it is, or tell the Implementer what to fix.`,
  },
  gate_rounds: {
    reason: 'Codex round limit reached',
    button: (job: JobRow) => (stopCount(job) ? `Decide ${counted(stopCount(job) ?? 0, 'finding')}` : 'Decide the findings'),
    sentence: (job: JobRow) => `Codex kept asking for fixes that did not bring the open findings down. Tell it to go on (a new count), accept the change without its ${stopCount(job) !== null ? counted(stopCount(job) ?? 0, 'open finding') : 'open findings'}, or tell the Implementer what to fix.`,
  },
  gate_budget: {
    reason: 'Codex token budget used up', button: () => 'Decide',
    sentence: (job: JobRow) => `The Codex gate used the token budget of this change. Tell it to go on (a new budget), ${claudeOn(job) ? "accept the change with Claude's clean review" : 'accept the change, which no reviewer passed'}, or tell the Implementer what to do.`,
  },
  iteration_limit: {
    reason: 'Fix round limit reached', button: () => 'Give a direction',
    sentence: () => 'The last Fix rounds did not bring the open findings down. Tell it to go on (it gets the held-back findings and a new count), accept the change with its open findings listed on the Merge request screen, or give a direction.',
  },
  tests_failed: {
    reason: 'Tests keep failing', button: () => 'Decide',
    sentence: (job: JobRow) => `The workspace's tests still fail after the Tests Fix rounds${testsEnding(job) !== null ? ` (${testsEnding(job)})` : ''}. Accept the change without passing tests, or tell the Implementer what to do.`,
  },
  e2e_failed: {
    reason: 'E2E specs keep failing', button: () => 'Decide',
    sentence: (job: JobRow) => `The workspace's e2e specs still fail after the E2E Fix rounds${testsEnding(job) !== null ? ` (${testsEnding(job)})` : ''}. Accept the change without passing e2e specs, or tell the Implementer what to do.`,
  },
  tests_unavailable: {
    reason: 'Tests could not run', button: (job: JobRow) => (retryOn(job) ? 'Retry' : 'Decide'),
    sentence: (job: JobRow) => `The workspace's tests could not run${said(job)}. Fix it on this machine and ${unavailableOffer(job, 'tests')}.`,
  },
  e2e_unavailable: {
    reason: 'E2E specs could not run', button: (job: JobRow) => (retryOn(job) ? 'Retry' : 'Decide'),
    sentence: (job: JobRow) => `The workspace's e2e specs could not run${said(job)}. Fix it on this machine and ${unavailableOffer(job, 'e2e specs')}.`,
  },
  builds_on_not_ready: {
    reason: 'The part it builds on is being changed', button: (job: JobRow) => (retryOn(job) ? 'Retry' : 'Tell it to go on'),
    sentence: (job: JobRow) => `The MR preparation waits for the part this one builds on${said(job)}.`,
  },
  max_turns: {
    reason: 'Turn limit reached', button: () => 'Tell it to go on',
    sentence: (job: JobRow) => `The Implementer used all its turns on iteration ${shownIteration(job)}. Tell it to go on.`,
  },
  gate_failed: {
    reason: 'Codex gate gave no verdict', button: () => 'Decide',
    sentence: (job: JobRow) => `The Codex gate stopped without a verdict. ${claudeOn(job) ? "Accept with Claude's clean review" : 'Accept the change, which no reviewer passed'}, or tell the Implementer to go on.`,
  },
  review_failed: {
    reason: 'Claude review could not run', button: () => 'Retry review',
    sentence: (job: JobRow) => `The Claude review of iteration ${shownIteration(job)} could not run. Retry it.`,
  },
  own_step_failed: {
    reason: 'Workflow step failed', button: () => 'Retry',
    sentence: (job: JobRow) => firstLine(job.error?.message) || 'The workflow step failed. Retry it, or abort the job.',
  },
  own_command_failed: {
    reason: 'Workflow command failed', button: () => 'Retry',
    sentence: (job: JobRow) => job.error?.message || 'The step\'s command failed. Retry or abort the job.',
  },
  own_command_unknown: {
    reason: 'Workflow command has no result', button: () => 'Retry',
    sentence: (job: JobRow) => job.error?.message || 'Nobody knows what the step\'s command did. Check that, then retry or abort the job.',
  },
  serve_restarted: {
    reason: 'Interrupted by a restart', button: () => 'Tell it to go on',
    sentence: (job: JobRow) => `sf serve restarted while iteration ${shownIteration(job)} ran. Tell the Implementer to go on.`,
  },
  mr_serve_restarted: {
    reason: 'MR preparation interrupted', button: (job: JobRow) => (retryOn(job) ? 'Retry' : 'Tell it to go on'),
    sentence: (job: JobRow) => (retryOn(job)
      ? 'The MR preparation was interrupted. Retry prepares the MR again without a new review; Tell it to go on reviews the iteration again.'
      : 'The MR preparation was interrupted. Tell the Implementer to go on: the iteration is reviewed again and the MR is prepared again.'),
  },
  usage_limit: {
    reason: 'Usage limit reached', button: () => 'Tell it to go on',
    sentence: (job: JobRow) => `The Claude usage limit was reached${resetTime(job) !== null ? `; it resets at ${resetTime(job)}` : ''}. Tell the Implementer to go on after that.`,
  },
  session_failed: {
    reason: 'Implementer session failed', button: () => 'Tell it to go on',
    sentence: (job: JobRow) => `The Implementer's session failed${said(job)}. Tell it to go on, or restart.`,
  },
  sandbox_unavailable: {
    reason: 'Sandbox unavailable', button: () => 'Tell it to go on',
    sentence: (job: JobRow) => `The Implementer's sandbox could not start${said(job)}. Fix it on this machine, then tell it to go on.`,
  },
  workflow_question: {
    reason: 'Question', button: () => 'Answer',
    sentence: (job: JobRow) => job.error?.message || 'A workflow step asks a question.',
  },
  workflow_edge_question: {
    reason: 'Question', button: () => 'Answer',
    sentence: (job: JobRow) => job.error?.message || 'A workflow step has used up its rounds. Is its result good enough to go on?',
  },
  workflow_auth_refresh_required: {
    reason: 'Agent sign-in required', button: (job: JobRow) => (job.early_step === true ? 'Retry' : 'Tell it to go on'),
    sentence: (job: JobRow) => (job.early_step === true ? 'Sign in to the agent on this machine, then retry the step.' : 'Sign in to the agent on this machine, then tell it to go on.'),
  },
  // Match the labels and message in src/execution/workflow-skill-launch.ts.
  skill_unavailable: {
    reason: 'Pinned skill unavailable', button: () => 'Open the job',
    sentence: () => 'A skill pinned to this job is missing or corrupt. Restart with the current selection, or abort.',
  },
  workflow_route_unsupported: {
    reason: 'Workflow cannot go on', button: () => 'Restart or abort',
    sentence: (job: JobRow) => firstLine(job.error?.message),
  },
  // Retry starts the held step fresh.
  workflow_sandbox_unavailable: {
    reason: 'Workflow sandbox unavailable', button: () => 'Retry',
    sentence: () => 'The workflow command sandbox could not start. Fix it on this machine, then retry the step.',
  },
  sandbox_integrity_changed: {
    reason: 'Protected files changed', button: () => 'Retry',
    sentence: () => 'A workflow command changed a protected file (.git, the agent configuration, a workflow or skill file). Check the worktree, then retry the step.',
  },
  command_unavailable: {
    reason: 'A command could not run', button: () => 'Retry',
    sentence: (job: JobRow) => `A command of the workspace could not run${said(job)}. Fix it on this machine, then Retry.`,
  },
  builtin_unavailable: {
    reason: 'Workflow builtin unavailable', button: () => 'Retry',
    sentence: () => 'The workflow builtin lacks the required capability. Retry the step, or abort.',
  },
  hook_failed: {
    reason: 'Workflow hook failed', button: () => 'Restart or abort',
    sentence: () => 'Check the hook configuration, then restart or abort.',
  },
  design_proof_required: {
    reason: 'Design proof required', button: () => 'Restart or abort',
    sentence: (job: JobRow) => firstLine(job.error?.message) || 'The delivery needs a passing design review of its exact change. Restart or abort the job.',
  },
  publish_failed: {
    reason: 'Iteration not published', button: () => 'Tell it to go on',
    sentence: (job: JobRow) => `The factory could not publish the Report and Patch of iteration ${shownIteration(job)}. Tell it to go on to try again.`,
  },
  mr_conflict: {
    reason: 'Rebase conflict', button: () => 'Tell it how',
    sentence: (job: JobRow) => `The change conflicts with ${job.base}. Tell the Implementer how to go on, or abort.`,
  },
  tool_stalled: {
    reason: 'Command hung', button: () => 'Tell it how',
    sentence: (job: JobRow) => `A command of the Implementer hung twice in iteration ${shownIteration(job)}. Tell it how to go on, or abort.`,
  },
  implementer_question: {
    reason: 'Question for you before any change', button: () => 'Answer',
    sentence: () => 'The Implementer changed nothing and asks you something. Read the question and answer with Send.',
  },
  mr_text_missing: {
    reason: 'MR text missing or invalid', button: () => 'Tell it to fix it',
    sentence: (job: JobRow) => `The Implementer's MR text is missing or breaks a rule${said(job)}. Tell it to write it again.`,
  },
  mr_empty: {
    reason: 'Nothing to commit', button: () => 'Tell it what is missing',
    sentence: (job: JobRow) => `The reviewed change has nothing to commit against ${job.base}. Tell the Implementer what is missing, or abort.`,
  },
  unreviewed_change: {
    reason: 'Changed after review', button: () => 'Tell it how',
    sentence: () => 'The worktree changes at every MR preparation, after the review. Tell the Implementer how to leave it as reviewed, or abort.',
  },
  mr_failed: {
    reason: 'MR preparation failed', button: (job: JobRow) => (retryOn(job) ? 'Retry' : 'Tell it to go on'),
    sentence: (job: JobRow) => (retryOn(job)
      ? `The MR preparation failed${said(job)}. Retry prepares the MR again without a new review; Tell it to go on reviews the iteration again.`
      : `The MR preparation failed${said(job)}. Tell the Implementer to go on (the iteration is reviewed again), or abort.`),
  },
  fetch_failed: {
    reason: 'Fetch failed', button: (job: JobRow) => (retryOn(job) ? 'Retry' : 'Tell it to go on'),
    sentence: (job: JobRow) => `Git could not fetch ${job.base} from origin after the clean review. ${retryOn(job) ? 'Retry when the network is back.' : 'Tell the Implementer to go on when the network is back (the iteration is reviewed again).'}`,
  },
  guard_hit: {
    reason: 'Guard stopped the MR', button: (job: JobRow) => (retryOn(job) ? 'Retry' : 'Tell it how'),
    sentence: (job: JobRow) => `The guard stopped MR preparation${said(job)}. ${retryOn(job) ? 'Retry runs it again' : 'Tell the Implementer how to go on'}, or abort.`,
  },
  worktree_remove_failed: {
    reason: 'Worktree not removed', button: () => 'Tell it to go on',
    sentence: (job: JobRow) => `The branch is prepared, but its worktree could not be removed${said(job)}. Remove it by hand, then tell the Implementer to go on.`,
  },
  mr_push_failed: {
    reason: 'Push failed', button: () => 'Push again',
    sentence: (job: JobRow) => `The push of ${job.branch} failed${said(job)}. Fix the cause, then push again.`,
  },
  mr_push_protected: {
    reason: 'Push refused', button: () => 'Open the job',
    sentence: (job: JobRow) => `The factory never pushes to ${job.branch}. Rename the branch on the Merge request screen, or abort.`,
  },
  other: {
    reason: 'Stopped', button: () => 'Open the job',
    sentence: (job: JobRow) => `The job stopped${said(job)}. Tell the Implementer what to do, or abort.`,
  },
};
interface StopWords {
  reason: string;
  button: (job: JobRow) => string;
  sentence: (job: JobRow) => string;
}
const isStopCode = (code: unknown): code is keyof typeof STOPS => typeof code === 'string' && Object.hasOwn(STOPS, code);
// Match the prefix in workflow-agent-launch.ts for both native stops and decision requests.
const WORKFLOW_SANDBOX_STOP = 'The workflow agent sandbox could not start';
const WORKFLOW_SANDBOX: Readonly<Record<'native' | 'request', StopWords>> = {
  native: {
    reason: 'Workflow agent sandbox could not start', button: (job: JobRow) => (job.early_step === true ? 'Retry' : 'Tell it to go on'),
    // The server supplies safe reason text with no paths or diagnostics.
    sentence: (job: JobRow) => `${firstLine(job.error?.message).replace(/\.$/, '')}. Fix it on this machine, then ${job.early_step === true ? 'retry the step' : 'tell it to go on'}.`,
  },
  request: {
    reason: 'Workflow agent sandbox could not start', button: () => 'Decide in the CLI',
    sentence: (job: JobRow) => `${WORKFLOW_SANDBOX_STOP}. Answer the decision with sf decision resolve (Retry or Stop): sf decision list ${job.workspace} ${job.ticket}. Or abort the job.`,
  },
};
// The stops at a step after Implement share review_failed with the Claude review. Their messages end with
// what Retry review and a message do there, and an error can stand before that on lines of its own. Keep
// the first one in sync with ownStepFailed in src/own-step-result.ts, and the others with answerNext in
// src/execution/reader-fix.ts.
const STEP_FAILED_END = /(?:^|\n)The step ([a-z][a-z0-9_-]*) failed: [^\n]*\nRetry review runs it again\. A message goes to the Implementer,(?: with what the (?:readers|steps) before it asked for,)? and the reviews follow without the step(?: and the (?:readers|steps) after it)?\.$/;
const ANSWER_SAVED_END = /(?:^|\n)The answer of the step ([a-z][a-z0-9_-]*) is saved\. Retry review goes on with the next (?:reader|step)\. A message goes to the Implementer,(?: with what the (?:readers|steps) asked for,)? and the reviews follow without the (?:readers|steps) that are left\.$/;
const NO_CHANGE_END = /(?:^|\n)The step ([a-z][a-z0-9_-]*) has no change for the Implementer\. Retry review goes on with the reviews\. A message goes to the Implementer, and the reviews follow\.$/;
const UNSENT_END = /(?:^|\n)The changes the (?:step [a-z][a-z0-9_-]* asks|readers asked|steps asked) for \(([1-9]\d*)\) were not sent to the Implementer\. Retry review sends them, and so does a message, before your text\.$/;
function afterImplementReason(message: string): string | undefined {
  const failed = STEP_FAILED_END.exec(message)?.[1];
  if (failed !== undefined) {
    return `${wpHuman(failed)} could not run`;
  }
  const saved = (ANSWER_SAVED_END.exec(message) ?? NO_CHANGE_END.exec(message))?.[1];
  if (saved !== undefined) {
    return `The answer of ${wpHuman(saved)} is saved`;
  }
  const unsent = Number(UNSENT_END.exec(message)?.[1] ?? 0);
  return unsent === 0 ? undefined : `${counted(unsent, 'change')} ${unsent === 1 ? 'was' : 'were'} not sent`;
}
// What such a message says: what happened, its last line, and the lines before that.
interface AfterImplement {
  reason: string;
  sentence: string;
  before: string;
}
function afterImplement(code: unknown, message: unknown): AfterImplement | undefined {
  if (code !== 'review_failed' || typeof message !== 'string') {
    return undefined;
  }
  const reason = afterImplementReason(message);
  const last = message.lastIndexOf('\n') + 1;
  return reason === undefined ? undefined : { reason, sentence: message.slice(last), before: message.slice(0, last).trim() };
}
// A failure whose message was cut before that end still names its step where it stands at the beginning.
const OWN_STEP_STOP = /^The step ([a-z][a-z0-9_-]*) failed: /;
function ownStepWords(code: unknown, message: unknown): StopWords | undefined {
  const after = afterImplement(code, message);
  if (after !== undefined) {
    return { reason: after.reason, button: STOPS.review_failed.button, sentence: () => after.sentence };
  }
  const id = code === 'review_failed' && typeof message === 'string' ? OWN_STEP_STOP.exec(message)?.[1] : undefined;
  if (id === undefined) {
    return undefined;
  }
  const name = wpHuman(id);
  return {
    reason: `${name} could not run`, button: () => 'Retry step',
    sentence: (job: JobRow) => `The step ${name} could not run on iteration ${shownIteration(job)}. Retry it, or send a message to go on without it.`,
  };
}
// When stop codes are shared, use the message to identify own-step and workflow sandbox stops.
function stopEntry(code: unknown, message?: unknown): StopWords {
  const told = ownStepWords(code, message);
  if (told !== undefined) {
    return told;
  }
  if (typeof message === 'string' && message.startsWith(WORKFLOW_SANDBOX_STOP) && (code === 'sandbox_unavailable' || code === 'decision_requested')) {
    return code === 'sandbox_unavailable' ? WORKFLOW_SANDBOX.native : WORKFLOW_SANDBOX.request;
  }
  return isStopCode(code) ? STOPS[code] : STOPS.other;
}

// The three messages of judgementStop in src/own-step-result.ts. One of them has no count.
const JUDGEMENT_STOP = /^The step ([a-z][a-z0-9_-]*) asks for (?:([1-9]\d*) changes?|changes)(?:\. The comments are in Review results|(, but the comments cannot be read))\. Run sf retry to let it judge again\.$/u;
// The words of the judgement that a job stands at. Undefined for every other stop, also for another
// failure of a step. An entry of an earlier stop does not ask for them.
function judgedStop(job: JobSummary): StopWords | undefined {
  const found = job.state === 'needs_human' && job.error?.code === 'own_step_failed' ? JUDGEMENT_STOP.exec(job.error.message) : null;
  if (found === null) {
    return undefined;
  }
  const [, step, count, gone] = found;
  const reason = `${wpHuman(step!)} asks for ${count === undefined ? 'changes' : counted(Number(count), 'change')}`;
  return {
    reason, button: STOPS.own_step_failed.button,
    sentence: () => `${reason}${gone ?? '. The comments are in Review results'}. Retry to let it judge again.`,
  };
}

// Before the first published change there is no Implementer to tell what to do.
const EARLY_STOP: StopWords = {
  reason: 'Workflow stopped', button: () => 'Open the job',
  sentence: (job: JobRow) => `The workflow stopped${said(job)}. Restart it from the beginning, or abort.`,
};
// A stop that takes an answer has words of its own, also where it offers Restart beside it.
const takesAnswer = (job: JobSummary): boolean => listedActions(job).some((shown) => shown.action === 'answer-yes');
const restartOnly = (job: JobRow): boolean => job.state === 'needs_human' && job.early_step === true && !takesAnswer(job) && listedActions(job).some((shown) => shown.action === 'restart');
// The words of the stop a job stands at. The server's actions tell where an early stop leads on only
// by Restart, so the sentence that asks for it stands only where that button does. A judgement always
// has Retry.
const jobStop = (job: JobRow): StopWords => judgedStop(job) ?? (restartOnly(job) ? EARLY_STOP : stopEntry(job.stop_code, job.error?.message));

const actionResult = (result: unknown): ActionResult => (result !== null && typeof result === 'object' ? (result as ActionResult) : {});

// The note of a completed job says what of it stays. Without one nothing is added.
const withNote = (text: string, note: string | undefined): string => (typeof note === 'string' && note.trim() !== '' ? `${text} ${note}` : text);
const RESULTS_STAY = 'Its results stay in Stats, under Jobs.';

// A successful HTTP response can report a failed job action.
function describeOutcome(action: string, result: unknown, earlyStep: boolean): Outcome {
  const data = actionResult(result);
  const detail = data.error ? `${data.error.code}: ${data.error.message}` : '';
  if (action === 'archive' && data.completed === true) {
    return { level: 'ok', text: withNote(`Archived the job's record in ${data.archived ?? 'the state directory'}. ${RESULTS_STAY}`, data.completion_note) };
  }
  if (action === 'archive') {
    return { level: 'ok', text: `Archived: the job left the list (its history is in ${data.archived ?? 'the state directory'}); the branch ${data.branch ?? ''} is untouched.` };
  }
  if (action === 'approve') {
    if (data.state === 'pushed') {
      const text = `Pushed ${data.branch}.${data.title ? ` ${data.title}` : ''}${typeof data.message === 'string' ? ` ${data.message}` : ''}`;
      return typeof data.link === 'string'
        ? { level: 'ok', text: `${text} Merge request:`, link: data.link }
        : { level: 'ok', text: `${text} No merge request link: the origin URL could not be parsed. Open the merge request for branch ${data.branch} by hand.` };
    }
    if (data.state === 'needs_human' || (data.state === 'handed_over' && data.error)) {
      return { level: 'error', text: `Not pushed: the push failed (${detail || 'no details'}). Fix it, then approve again.` };
    }
    return { level: 'warn', text: `Not pushed: the job is ${data.state}${detail ? ` (${detail})` : ''}.` };
  }
  if (action === 'handover') {
    return { level: 'ok', text: `Handed over: ${data.branch} is checked out in your checkout with the job's changes as Local Changes and the commit message prefilled.` };
  }
  if (action === 'takeback') {
    return { level: 'ok', text: `Taken back: your checkout is back where it was; ${data.branch} waits for you to approve (state ${data.state}).` };
  }
  if (action === 'handed-done') {
    return { level: 'ok', text: `Pushed by you: ${data.branch} is on origin${typeof data.commit === 'string' ? ` at ${data.commit.slice(0, 12)}` : ''}; the job is ${data.state}.` };
  }
  if (action === 'merged-archive') {
    return { level: 'ok', text: `Merged and archived: the job left the board (its history is in ${data.archived ?? 'the state directory'}); the branch ${data.branch ?? ''} is untouched.` };
  }
  if (action === 'mr-create') {
    if (data.mr !== null && typeof data.mr === 'object') {
      const pushed = typeof data.link === 'string' ? `Pushed ${data.branch}. ` : '';
      return { level: 'ok', text: `${pushed}Merge request #${data.mr.number} ${data.mr.reused === true ? 'was already open; reused' : 'opened'}:`, link: data.mr.url };
    }
    if (data.state === 'pushed' && data.error) {
      return { level: 'error', text: `Pushed ${data.branch}, but the merge request was not opened (${detail}). Fix it, then create the merge request again.` };
    }
    if (data.state === 'needs_human' || (data.state === 'handed_over' && data.error)) {
      return { level: 'error', text: `Not pushed: the push failed (${detail || 'no details'}). Fix it, then try again.` };
    }
    return { level: 'warn', text: `No merge request: the job is ${data.state}${detail ? ` (${detail})` : ''}.` };
  }
  if (action === 'mr-merge') {
    const commit = typeof data.mr?.merge_commit === 'string' ? ` (merge commit ${data.mr.merge_commit.slice(0, 12)})` : '';
    return { level: 'ok', text: `Merged merge request #${data.mr?.number}${commit}.` };
  }
  if (action === 'mr-status') {
    const text = [mrFoundText(data), data.status !== null && typeof data.status === 'object' ? mrStatusText(data.status) : ''].filter((part) => part !== '').join(' ');
    return text !== '' ? { level: 'ok', text } : { level: 'warn', text: 'The host said nothing of the merge request.' };
  }
  if (action === 'review') {
    return { level: 'ok', text: `The review of iteration ${data.iteration} runs again (state ${data.state}).` };
  }
  if (action === 'last-review-dismiss' && typeof data.dismissed === 'number') {
    return { level: 'ok', text: `Dismissed ${counted(data.dismissed, 'comment')} of the last review.` };
  }
  if (action === 'screenshots-confirm') {
    return { level: 'ok', text: 'Screenshots confirmed: automatic landing may merge this job once nothing else holds it.' };
  }
  if (action === 'retry') {
    return { level: 'ok', text: earlyStep ? 'The workflow step runs again.' : `MR preparation runs again (state ${data.state}).` };
  }
  if (action === 'answer') {
    return { level: 'ok', text: data.state === 'needs_human' ? 'Answered. The workflow waits for you again.' : 'Answered. The workflow goes on.' };
  }
  if (action === 'accept') {
    return { level: 'ok', text: `Accepted over the gate: the factory prepares the MR of iteration ${data.iteration} (state ${data.state}).` };
  }
  if (action === 'settle' && data.id === undefined) {
    // A batch settlement omits the finding ID.
    return { level: 'ok', text: data.state === 'working' ? 'Sent: the Implementer works on the fixes you chose; the findings left are accepted risks.' : `Settled: the findings left are accepted risks (state ${data.state}).` };
  }
  if (action === 'settle') {
    const status = data.status === 'accepted_risk' ? 'accepted as a risk' : data.status === 'user_fix' ? 'to be fixed' : data.status;
    const waiting = Array.isArray(data.waiting) ? data.waiting : [];
    return waiting.length > 0
      ? { level: 'ok', text: `Settled ${data.id}: ${status}. Still to settle: ${waiting.join(', ')}.` }
      : { level: 'ok', text: `Settled ${data.id}: ${status} (state ${data.state}).` };
  }
  if (action === 'pause') {
    if (data.state === 'paused' && data.step === 'workflow_step') {
      return { level: 'ok', text: `Paused during the workflow step: nothing of the job runs; the worktree and the branch ${data.branch} stay. Resume goes on from there.` };
    }
    return data.state === 'paused'
      ? { level: 'ok', text: `Paused${data.step ? ` during the ${data.step}` : ''}: nothing of the job runs; the worktree, the branch ${data.branch} and the session stay.` }
      : { level: 'warn', text: `Not paused: the step had ended as the job stopped; the job is ${data.state}.` };
  }
  if (action === 'resume') {
    if (data.step === 'workflow_step' || data.state === 'running_step') return { level: 'ok', text: 'Resumed the workflow step.' };
    // Paused MR preparation returns no step name. A usage-limit park returns the interrupted step.
    // Both replay with the saved Task copy and report any edits without applying them.
    // Recovery can stop the job again before the reply.
    const paused = data.step === null && !['awaiting_review', 'working'].includes(String(data.state));
    const mrStep = paused ? 'MR preparation' : ({ mr_text: 'the MR text turn', mr_rebase: 'the rebase of MR preparation', move_rebase: 'the move onto the base' } as Record<string, string>)[String(data.step)];
    const changed = data.task_changed !== true ? '' : mrStep !== undefined ? ` The Task file changed while the job was ${paused ? 'paused' : 'parked'}; MR preparation uses the previous copy.` : ' The changed Task file went with it.';
    if (mrStep !== undefined) return data.state === 'working' ? { level: 'ok', text: `Resumed: ${mrStep} went on, and the Implementer works on the Fix saved for it.${changed}` } : ['preparing_mr', 'awaiting_review', 'ready_for_human_review', 'handed_over'].includes(String(data.state)) ? { level: 'ok', text: `Resumed: ${mrStep} ${paused ? 'goes on at the step that was cut off' : 'runs again'}.${changed}` } : { level: 'warn', text: `Resumed, but ${mrStep} stopped again; the job is ${data.state}.${changed}` };
    return data.step === 'turn' || data.state === 'working'
      ? { level: 'ok', text: `Resumed: the Implementer goes on with iteration ${Number(data.iteration) + 1}.${changed}` }
      : { level: 'ok', text: `Resumed: ${data.step ? `the ${data.step} of iteration ${data.iteration} runs again` : `the job awaits review of iteration ${data.iteration}`}.${changed}` };
  }
  if (action === 'restart') {
    const kept = Array.isArray(data.kept) && data.kept.length > 0 ? ` ${data.kept.length === 1 ? '1 file' : `${data.kept.length} files`} of the old worktree ${data.kept.length === 1 ? 'was' : 'were'} copied in.` : '';
    const branch = typeof data.branch_deleted === 'string' ? ` The old branch ${data.branch_deleted} was deleted.` : '';
    return { level: 'ok', text: `Restarted on ${data.branch} from the current Task file (the old job is in ${data.archived}).${branch}${kept}` };
  }
  if (action === 'abort') {
    if (data.error) {
      return { level: 'error', text: `The job ended (${data.state}), but discard failed: ${detail} The discard may be partial: look at the branch ${data.branch} and the worktree by hand before relying on either.` };
    }
    return data.discarded === true
      ? { level: 'ok', text: `Aborted; the branch ${data.branch}, its worktree and its changes were removed.` }
      : { level: 'ok', text: `Aborted; the branch ${data.branch} stays${typeof data.worktree === 'string' ? ` with its worktree ${data.worktree}` : ''}.` };
  }
  return data.queued === true
    ? { level: 'ok', text: `Queued: the message runs after the current turn ends (state ${data.state}); it has not run yet.` }
    : { level: 'ok', text: `Sent: the Implementer is working on it (state ${data.state}).` };
}

const DONE_TEXT: Readonly<Record<string, string>> = {
  say: 'Message sent', quickfix: 'Quick fix sent', approve: 'Pushed', abort: 'Aborted', review: 'The review runs again', accept: 'The MR is being prepared', settle: 'Settled',
  archive: 'Archived', 'mr-create': 'Merge request opened', 'mr-merge': 'Merged', 'mr-status': 'MR status read',
  pause: 'Paused', resume: 'Resumed', restart: 'Restarted', handover: 'Handed over to your checkout', takeback: 'Taken back', 'handed-done': 'Your push is recorded',
  'merged-archive': 'Merged and archived', 'screenshots-confirm': 'Screenshots confirmed',
  'last-review-send': 'Comments sent', 'last-review-dismiss': 'Comments dismissed',
};

function doneText(action: string, result: unknown): string {
  const data = actionResult(result);
  return action === 'archive' && data.completed === true ? withNote(`Archived the job's record. ${RESULTS_STAY}`, data.completion_note) : DONE_TEXT[action] ?? 'Done';
}
