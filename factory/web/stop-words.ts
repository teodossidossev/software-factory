// stop-words.js, a dashboard script (DASHBOARD_SCRIPTS in src/dashboard.ts) right before header.js,
// built from web/stop-words.ts into dist/web/: the words of each stop for the cards and the job
// page, keyed by the server's stop_code, and their helpers. A classic script, loaded in order with
// defer, sharing the page's globals with the others. This file has no import or export on purpose:
// the compiler keeps it a script, so its top-level names stay the page's globals.
'use strict';

// The number of things a stopped job waits on (the jobs payload's stop.items); null when not known.
const stopCount = (job: JobRow): number | null => (Array.isArray(job.stop?.items) ? job.stop.items.length : null);
// The first line of the job's error message, after ": ", or nothing.
const said = (job: JobRow): string => (firstLine(job.error?.message) === '' ? '' : `: ${firstLine(job.error?.message).replace(/\.$/, '')}`);
// When the Claude usage limit of a usage_limit stop resets ("You've hit your … limit · resets 3am (Europe/Sofia)").
const resetTime = (job: JobRow): string | null => /resets\s+(.+)$/i.exec(firstLine(job.error?.message))?.[1] ?? null;
// How the last run of a tests_failed or e2e_failed stop ended: "exit 1" or "timed out after 30 min"
// of its message.
const testsEnding = (job: JobRow): string | null => /\((exit -?\d+|timed out after [^)]+)\) on iteration/.exec(firstLine(job.error?.message))?.[1] ?? null;
// What a job at tests_unavailable or e2e_unavailable takes now: Retry or, where none applies, a
// message, and the Accept while it is available (never on the workflow engine). what: tests or e2e specs.
const unavailableOffer = (job: JobRow, what: string): string => `${retryOn(job) ? 'Retry' : 'send a message'}${job.availability?.accept === '' ? `, or accept without ${what}` : ''}`;
// The limit a stop's message records: SF_GATE_MAX_ROUNDS (5), SF_MAX_ITERATIONS is 3, the workflow's
// limit of 4 (either's, when the job's claim froze it), a budget of 120000 tokens; null without one.
const recordedLimit = (job: JobRow): number | null => {
  const found = /SF_GATE_MAX_ROUNDS \((\d+)\)|SF_MAX_ITERATIONS is (\d+)|the workflow's limit of (\d+)|budget of (\d+)/.exec(String(job.error?.message ?? ''));
  return found === null ? null : Number(found[1] ?? found[2] ?? found[3] ?? found[4]);
};

// The reason a stop card gives (web/composer.ts stopCard), with the limit its message records.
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

// The stop card's lead: its reason, whether Claude's review of the iteration is clean, and what to do.
const cardLead = (job: JobRow, clean: boolean): string => `${cardReason(job)}.${clean ? " Claude's review is clean." : ''} ${job.stop_code === 'review_churn'
  ? 'Accept the risk or must fix each, or tell the Implementer what to do.' : 'Tick what should still be fixed; the rest is accepted.'}`;

// The stop card's batch button (web/composer.ts stopCard): with a Fix saved and not applied, the
// batch that applies it as saved, whatever is ticked; at no tick on an escalation, the batch that
// accepts them all (and applies the earlier fixes when there are some); else Fix ticked (N).
const batchLabel = (offer: StopFindings, ticked: number, code: string | null | undefined): string => (offer.saved_fix ? 'Apply the saved fix'
  : ticked === 0 && code === 'escalated' ? (offer.earlier_fixes ? 'Accept remaining and apply earlier fixes' : 'Accept all and review again') : `Fix ticked (${ticked})`);
// Why the batch button is off for its ticks: no tick where the batch needs one (not with a saved
// Fix, not on an escalation); '' otherwise.
const batchTickOff = (offer: StopFindings, ticked: number, code: string | null | undefined): string => (ticked === 0 && !offer.saved_fix && code !== 'escalated' ? 'tick a finding to fix first.' : '');
// The line under a batch card's findings: what becomes of the unticked ones, or, with a Fix saved and
// not applied, that the batch applies it as it was saved.
const batchNote = (offer: StopFindings): string => (offer.saved_fix ? 'A fix was saved for this stop and has not started yet: apply it as saved to go on.' : 'Unticked findings become accepted risks.');

// The buttons of a ledger entry to settle: the words of src/stops.ts's SETTLE_LABELS, which the
// explanation's answers name too ("Must fix (R5)").
const SETTLE_LABELS = { accept: 'Accept risk', fix: 'Must fix' } as const;
const SETTLE_CHOICE = `${SETTLE_LABELS.accept} or ${SETTLE_LABELS.fix}`;

// The words of each stop for the cards and the job page (its header, its stop block and
// its composer), keyed by the server's stop_code (the rows of factory/src/stops.ts;
// a stop's kind is the payload's stop_kind, so a decision never shows as an error). Each entry:
// the card's reason, the sentence (with the job's numbers, or the words without one that is not
// known) and the card's button. N, M, X and T come from the job.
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
  // session_failed with the usage-limit message.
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
  workflow_auth_refresh_required: {
    reason: 'Agent sign-in required', button: () => 'Tell it to go on',
    sentence: () => 'Sign in to the agent on this machine, then tell it to go on.',
  },
  // src/execution/workflow-skill-launch.ts's SKILL_UNAVAILABLE_REASON, _BUTTON and _MESSAGE.
  skill_unavailable: {
    reason: 'Pinned skill unavailable', button: () => 'Open the job',
    sentence: () => 'A skill pinned to this job is missing or corrupt. Restart with the current selection, or abort.',
  },
  // A step or a setting of the job's workflow that the engine cannot run: the message's one line names it
  // and ends with what to do.
  workflow_route_unsupported: {
    reason: 'Workflow cannot go on', button: () => 'Restart or abort',
    sentence: (job: JobRow) => firstLine(job.error?.message),
  },
  // A guarded workflow command or builtin: Retry runs the held step again, fresh.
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
  // A workflow hook failed: Restart (a new run) or Abort, nothing else.
  hook_failed: {
    reason: 'Workflow hook failed', button: () => 'Restart or abort',
    sentence: () => 'Check the hook configuration, then restart or abort.',
  },
  // No passing design proof of the tree to deliver: the server's message says why (findings, no
  // usable proof, another commit) and ends with what to do.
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
    sentence: (job: JobRow) => `The rebase onto ${job.base} conflicts and the Implementer could not resolve it. Tell it how, or abort.`,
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
  // The guard's stops of MR preparation: guard_hit, guard_terms_invalid, guard_failed.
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
  // Any other code.
  other: {
    reason: 'Stopped', button: () => 'Open the job',
    sentence: (job: JobRow) => `The job stopped${said(job)}. Tell the Implementer what to do, or abort.`,
  },
};
// The words of a stop: an entry of STOPS.
interface StopWords {
  reason: string;
  button: (job: JobRow) => string;
  sentence: (job: JobRow) => string;
}
// A code with an entry of STOPS.
const isStopCode = (code: unknown): code is keyof typeof STOPS => typeof code === 'string' && Object.hasOwn(STOPS, code);
// The first words of a workflow agent's sandbox refusal (src/execution/workflow-agent-launch.ts's
// WORKFLOW_SANDBOX_STOP): the native stop's message and its decision request's both start with them.
const WORKFLOW_SANDBOX_STOP = 'The workflow agent sandbox could not start';
// The words of a workflow agent's sandbox refusal: its native stop (Go on once fixed) and its
// decision request (answered in the CLI with Retry or Stop).
const WORKFLOW_SANDBOX: Readonly<Record<'native' | 'request', StopWords>> = {
  native: {
    reason: 'Workflow agent sandbox could not start', button: () => 'Tell it to go on',
    // The message names what failed after the first words (the reason's words, never a path).
    sentence: (job: JobRow) => `${firstLine(job.error?.message).replace(/\.$/, '')}. Fix it on this machine, then tell it to go on.`,
  },
  request: {
    reason: 'Workflow agent sandbox could not start', button: () => 'Decide in the CLI',
    sentence: (job: JobRow) => `${WORKFLOW_SANDBOX_STOP}. Answer the decision with sf decision resolve (Retry or Stop): sf decision list ${job.workspace} ${job.ticket}. Or abort the job.`,
  },
};
// The last words of a hold of a rebase conflict's resolution at Commit (src/stops.ts's CONFLICT_HOLD_TAIL):
// its sandbox refusal, its failed sign-in, or the recovery stop that keeps its record. Its persisted
// message is its instructions, shown whole; only Restart and Abort go on.
// The recovery stop's code has no row of its own (its stop_code is other): its first words tell it.
const CONFLICT_HOLD_TAIL = 'Restart or Abort the job.';
const RECOVERY_INVALID_WORDS = 'Workflow recovery data is missing or invalid.';
const CONFLICT_HOLD_REASONS: Readonly<Record<string, string>> = {
  sandbox_unavailable: 'Workflow agent sandbox could not start', workflow_auth_refresh_required: 'Agent sign-in required', other: 'Conflict resolution interrupted',
};
// The words of a conflict hold, or undefined for any other stop.
function conflictHoldWords(code: unknown, message: unknown): StopWords | undefined {
  if (typeof message !== 'string' || typeof code !== 'string' || !Object.hasOwn(CONFLICT_HOLD_REASONS, code) || !message.endsWith(` ${CONFLICT_HOLD_TAIL}`) || (code === 'other' && !message.startsWith(RECOVERY_INVALID_WORDS))) {
    return undefined;
  }
  return { reason: CONFLICT_HOLD_REASONS[code]!, button: () => 'Restart or abort', sentence: (job: JobRow) => firstLine(job.error?.message) };
}
// Whether a job waits at a conflict hold: its board card says its saved instructions (web/board-cards.ts's nextStep).
const conflictHeld = (job: JobRow): boolean => job.state === 'needs_human' && conflictHoldWords(job.stop_code, job.error?.message) !== undefined;
// The first words of the stop of a workspace's own step that failed (src/own-step-result.ts's
// ownStepFailed), with the step's id; its code is a failed Claude review's.
const OWN_STEP_STOP = /^The step ([a-z][a-z0-9_-]*) failed: /;
// The words of such a stop, or undefined for any other.
function ownStepWords(code: unknown, message: unknown): StopWords | undefined {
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
// The entry of STOPS for a stop's canonical code (the server's stop_code); message: the stop's
// message, which tells a workflow agent's sandbox refusal from the Implementer's classic one, a
// workspace's own step from the Claude review, and a conflict hold at Commit by its last words.
function stopEntry(code: unknown, message?: unknown): StopWords {
  const told = conflictHoldWords(code, message) ?? ownStepWords(code, message);
  if (told !== undefined) {
    return told;
  }
  if (typeof message === 'string' && message.startsWith(WORKFLOW_SANDBOX_STOP) && (code === 'sandbox_unavailable' || code === 'decision_requested')) {
    return code === 'sandbox_unavailable' ? WORKFLOW_SANDBOX.native : WORKFLOW_SANDBOX.request;
  }
  return isStopCode(code) ? STOPS[code] : STOPS.other;
}
