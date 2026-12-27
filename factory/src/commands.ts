// Commands shared by the CLI and the server socket. The server validates arguments again.
import { parseArgs } from 'node:util';
import type { ToInstall } from './auto-update.js';
import type { Digests } from './digest-run.js';
import { COORDINATOR_ANSWERS, COORDINATOR_COMMANDS } from './coordinator.js';
import { FactoryError } from './errors.js';
import type { Execution } from './execution.js';
import type { DecisionAuthority } from './execution/workflow-decisions.js';
import { FINDINGS_ANSWERS, FINDINGS_COMMANDS } from './findings-checklist.js';
import type { OpenRequest, ReviewThread } from './forge-comments.js';
import { type Decision, DECISIONS } from './ledger.js';
import { localTime } from './local-time.js';
import { NORMS_ANSWERS, NORMS_COMMANDS } from './norms.js';
import { SHA256 } from './plan-approval.js';
import type { PlanRevisions } from './plan-revision.js';
import { MAX_RUNNING, MIN_RUNNING, ON_LIMIT_RULES, type QueueView, type RunQueue } from './queue.js';
import { landingUpdates, loadRegistry, WORKSPACE_NAME_DESCRIPTION, WORKSPACE_NAME_PATTERN } from './registry.js';
import { CHECKS_ANSWERS, CHECKS_COMMANDS } from './rule-checks.js';
import type { ServeBusy } from './service.js';
import type { Setup } from './setup.js';
import { dependencyWord } from './setup-dependencies.js';
import { type SkillsView, skillsLines, skillsView } from './skill-uses.js';
import type { TaskChecks } from './task-check.js';
import { TICKET_DESCRIPTION, TICKET_PATTERN } from './task-file.js';
import { VISION_ANSWERS, VISION_COMMANDS } from './vision.js';
import { DECISION_ANSWERS, DECISION_COMMANDS } from './decision-commands.js';
import { type Worklog, WORKLOG_ANSWERS, WORKLOG_COMMANDS } from './worklog.js';

// The CLI prints help and exits 2. The socket returns bad_request.
export class UsageError extends FactoryError {
  constructor(message: string) {
    super('bad_request', message);
    this.name = 'UsageError';
  }
}

export interface Serve {
  execution: Execution;
  queue: RunQueue;
  checks: TaskChecks;
  revisions: Pick<PlanRevisions, 'atWork'>;
  digests: Digests;
  worklog: Worklog;
  setup: Setup;
  // Undefined until the MCP endpoint listens.
  mcpPort(): number | undefined;
  // Undefined when automatic updates are off or nothing is due.
  toInstall?: () => Promise<ToInstall | undefined>;
  // Only the local CLI socket supplies authority to resolve decisions.
  decisionAuthority?: DecisionAuthority;
}

export type Flags = Readonly<Record<string, string | boolean | undefined>>;

export interface Command {
  name: string;
  // Brackets mark optional arguments, ... takes the rest, and a|b lists choices.
  // <workspace>, [workspace] and <ticket> check names. <N> requires digits.
  args: readonly string[];
  // Use --flag for booleans and --flag <value> for strings. N requires digits.
  // <workspace> and <ticket> check names. <sha256> requires 64 lowercase hex digits.
  flags?: readonly string[];
  // Use bare flag names, such as reported.
  requiredFlags?: readonly string[];
  // A description opts the command into table-driven CLI dispatch and help.
  description?: string;
  // Allows the socket request while sf update drains or builds.
  openWhileUpdating?: true;
  // The socket only exposes this with SF_TEST_HOOKS=on.
  testOnly?: true;
  // Return a UsageError message to refuse arguments that passed the checks above.
  refuse?(args: readonly string[], flags: Flags): string | undefined;
  run(serve: Serve, args: readonly string[], flags: Flags): Promise<unknown>;
}

export const COMMANDS = {
  start: {
    name: 'start', args: ['<workspace>', '<ticket>'],
    description: 'Start the job for .software-factory/<ticket>.md in a worktree of its own',
    run: (s, [w = '', t = '']) => s.execution.start(w, t),
  },
  queueList: {
    name: 'queue list', args: [], openWhileUpdating: true,
    description: 'The run queue: the limit of jobs at once, the running count, held or not (by hand, or by a job parked on a usage limit), what the factory has landed and not installed yet and what that waits for, the rule at a limit\'s reset, and the queued tickets in order with what each waits for, and the starts that failed',
    // A failed update lookup is logged and leaves the queue view available.
    run: async (s) => {
      const logUnknown = (what: string) => (error: unknown): undefined => {
        console.error(`sf queue list: ${what} is not known: ${error instanceof Error ? error.message : String(error)}`);
      };
      const updates = await loadRegistry().then(landingUpdates, logUnknown('whether the landing updates are off'));
      const toInstall = updates === 'on' ? await s.toInstall?.().catch(logUnknown('what is not installed yet')) : undefined;
      return { ...(await s.queue.view()), ...(updates === 'off' ? { landing_updates_off: true } : {}), ...(toInstall !== undefined ? { to_install: toInstall } : {}) };
    },
  },
  queueAdd: {
    name: 'queue add', args: ['<workspace>', '<ticket>'], flags: ['--at N'],
    description: 'Queue a planned ticket at position N (1-based; default: the end); sf serve starts it by itself when a slot is free, its lands_after tickets are merged, or completed without a change, and the Task check of its current Task file is ready',
    run: (s, [w = '', t = ''], { at }) => s.queue.add(w, t, typeof at === 'string' ? Number(at) : undefined),
  },
  queueRemove: {
    name: 'queue remove', args: ['<workspace>', '<ticket>'],
    description: 'Take a ticket out of the queue',
    run: (s, [w = '', t = '']) => s.queue.remove(w, t),
  },
  queueMove: {
    name: 'queue move', args: ['<workspace>', '<ticket>', '<N>'],
    description: 'Move a queued ticket to position N',
    run: (s, [w = '', t = '', n = '']) => s.queue.move(w, t, Number(n)),
  },
  queueLimit: {
    name: 'queue limit', args: ['<N>'],
    description: `Run up to N jobs at once (${MIN_RUNNING}-${MAX_RUNNING}, every workspace; default SF_MAX_JOBS); gates only the queue's own starts, a start by hand always goes`,
    run: (s, [n = '']) => s.queue.limit(Number(n)),
  },
  queueHold: {
    name: 'queue hold', args: ['[reason...]'],
    description: 'Hold the queue: it starts nothing until sf queue release',
    run: (s, words) => s.queue.hold(words.join(' ')),
  },
  queueRelease: {
    name: 'queue release', args: [],
    description: 'Release a held queue (a job parked on a usage limit still holds it until it goes on)',
    run: (s) => s.queue.release(),
  },
  queueOnLimit: {
    name: 'queue on-limit', args: [ON_LIMIT_RULES.join('|')],
    description: 'What happens when a usage limit resets: resume the parked jobs, then start queued tickets again (default); resume them and hold the queue; or hold the queue and let you resume them',
    run: (s, [rule = '']) => s.queue.rule(rule),
  },
  queueForce: {
    name: 'queue force', args: ['<workspace>', '<ticket>'],
    description: 'Start anyway: the queued ticket starts whatever its Task check says, until it leaves the queue',
    run: (s, [w = '', t = '']) => s.queue.force(w, t),
  },
  say: {
    name: 'say', args: ['<workspace>', '<ticket>', '<message...>'],
    description: 'Send a message into the job\'s Implementer session; on a handed-over job: Ask for changes (your checkout\'s edits go back into the job first)',
    run: (s, [w = '', t = '', ...words]) => s.execution.say(w, t, words.join(' ')),
  },
  quickfix: {
    name: 'quickfix', args: ['<workspace>', '<ticket>', '<message...>'],
    description: 'A quick fix of a job ready for review or handed over: one turn, then MR preparation without a review round while the change since the hand-over stays small (SF_QUICK_FIX_MAX_LINES, SF_QUICK_FIX_MAX_FILES) and away from sensitive paths; otherwise the full loop. On a handed-over job: Ask for changes first',
    run: (s, [w = '', t = '', ...words]) => s.execution.quickFix(w, t, words.join(' ')),
  },
  review: {
    name: 'review', args: ['<workspace>', '<ticket>'],
    description: 'Retry a failed Claude review (needs_human with review_failed) of the last iteration',
    run: (s, [w = '', t = '']) => s.execution.retryReview(w, t),
  },
  retry: {
    name: 'retry', args: ['<workspace>', '<ticket>'],
    description: 'Retry a transient MR preparation failure (fetch_failed, mr_serve_restarted, mr_interrupted, mr_commit_failed, mr_rebase_failed, mr_failed) or a stop of the guard (guard_hit, guard_terms_invalid, guard_failed) or a test or e2e command that could not run (tests_unavailable, e2e_unavailable) or a part whose earlier part has no prepared commit (builds_on_not_ready) without a new review; on mr_push_failed: push again; before the first change: run the workflow step again that failed (own_step_failed, own_command_failed), whose command has no result (own_command_unknown) or that its sign-in or sandbox stopped (workflow_auth_refresh_required, sandbox_unavailable)',
    run: (s, [w = '', t = '']) => s.execution.retryMr(w, t),
  },
  answer: {
    name: 'answer', args: ['<workspace>', '<ticket>', 'yes|no', '[text...]'],
    description: 'Answer the workflow step that waits for you, without running it again: yes is a pass, no a fail, and your words are the step\'s result',
    run: (s, [w = '', t = '', answer = '', ...words]) => s.execution.answerStep(w, t, answer, words.join(' ')),
  },
  accept: {
    name: 'accept', args: ['<workspace>', '<ticket>'],
    description: 'Accept a clean Claude review over a stopped gate (needs_human with gate_rounds, gate_budget or gate_failed) or a ledger stop (review_churn, review_disputed) or the Fix round limit (iteration_limit) or the workspace\'s tests or e2e specs (tests_failed, tests_unavailable, e2e_failed, e2e_unavailable: without passing them) and prepare the MR; on simplify_offered: skip the suggestions (listed on the Merge request screen)',
    run: (s, [w = '', t = '']) => s.execution.acceptGate(w, t),
  },
  simplify: {
    name: 'simplify', args: ['<workspace>', '<ticket>'],
    description: 'Apply the simplification pass\'s suggestions (needs_human with simplify_offered): one Fix section "Simplify", reviewed as usual; sf accept skips them',
    run: (s, [w = '', t = '']) => s.execution.simplify(w, t),
  },
  settle: {
    name: 'settle', args: ['<workspace>', '<ticket>', '<id>', DECISIONS.join('|'), '[note...]'],
    description: 'Settle an escalated or contested finding of the ledger (needs_human): accept the risk, or the Implementer must fix it; the job goes on once nothing is left to settle',
    run: (s, [w = '', t = '', id = '', decision = '', ...note]) => s.execution.settle(w, t, id, decision as Decision, note.join(' ')),
  },
  ...DECISION_COMMANDS,
  approve: {
    name: 'approve', args: ['<workspace>', '<ticket>'], flags: ['--as-is', '--commit <oid>'],
    description: 'Push the branch prepared at Clean; --as-is pushes it even if its tip was edited by hand; --commit approves the exact commit pushed (its full OID), for the job\'s current run: a workflow job pushes only with it',
    run: (s, [w = '', t = ''], flags) => s.execution.approve(w, t, flags['as-is'] === true, typeof flags.commit === 'string' ? { commit: flags.commit } : undefined),
  },
  // Release the ticket lock before scheduling a pass so the queue can start this ticket.
  // Ask for a pass even if the revision was already approved.
  planApprove: {
    name: 'plan approve', args: ['<workspace>', '<ticket>'], flags: ['--sha256 <sha256>', '--proposal <sha256>'],
    description: 'Approve the plan: your approval of the saved Task file (a written Task, no live job) goes into the ticket\'s History with its sha256, once per revision; --sha256 approves only the revision you reviewed (task_changed when the file is another one now); --proposal (with --sha256) also writes the Task check\'s proposed points of that revision, with that proposal id, into the Task file and approves the revision written',
    refuse: (_args, { sha256, proposal }) => (proposal !== undefined && sha256 === undefined ? '--proposal needs --sha256.' : undefined),
    run: async (s, [w = '', t = ''], { sha256, proposal }) => {
      const receipt = await s.queue.withTicket(w, t, () => s.setup.approvePlan(w, t, typeof sha256 === 'string' ? sha256 : undefined, typeof proposal === 'string' ? proposal : undefined));
      void s.queue.schedule();
      return receipt;
    },
  },
  // Refresh uses the Task revision read before fetching Jira to catch edits during the fetch.
  planRefresh: {
    name: 'plan refresh', args: ['<workspace>', '<ticket>'],
    description: 'Refresh a Jira plan: read its saved Jira issue again and save what changed (a new revision, which needs a new plan check and approval); local notes, other front matter and images stay',
    run: (s, [w = '', t = '']) => s.setup.refreshPlan(w, t),
  },
  mrCreate: {
    name: 'mr create', args: ['<workspace>', '<ticket>'], flags: ['--commit <oid>'],
    description: 'Open the merge request of a pushed job on GitHub or GitLab (or reuse the open one); from ready_for_human_review: approve, then open it (--commit: the exact commit the push sends, its full OID, for the job\'s current run; a workflow job pushes only with it)',
    run: (s, [w = '', t = ''], flags) => s.execution.createMergeRequest(w, t, typeof flags.commit === 'string' ? { commit: flags.commit } : undefined),
  },
  mrMerge: {
    name: 'mr merge', args: ['<workspace>', '<ticket>'],
    description: 'Merge the job\'s open merge request through the host\'s API; refused with the host\'s reason when it cannot be merged',
    run: (s, [w = '', t = '']) => s.execution.mergeMergeRequest(w, t),
  },
  mrStatus: {
    name: 'mr status', args: ['<workspace>', '<ticket>'], openWhileUpdating: true,
    description: 'The merge request\'s state on the host: open, merged or closed, mergeable or not, the checks; without a record, the open one of the job\'s branch is found and recorded',
    run: (s, [w = '', t = '']) => s.execution.mergeRequestStatus(w, t),
  },
  mrList: {
    name: 'mr list', args: ['<workspace>'], openWhileUpdating: true,
    description: 'The open merge requests of the workspace\'s origin, newest update first (at most 50); nothing is written to the host',
    run: async (s, [w = '']) => ({ merge_requests: await s.execution.openMergeRequests(w) }),
  },
  mrComments: {
    name: 'mr comments', args: ['<workspace>', '<N>'], openWhileUpdating: true,
    description: 'The review threads of merge request N of the workspace\'s origin, oldest first; nothing is written to the host',
    run: async (s, [w = '', n = '']) => ({ threads: await s.execution.mergeRequestThreads(w, Number(n)) }),
  },
  pause: {
    name: 'pause', args: ['<workspace>', '<ticket>'], openWhileUpdating: true,
    description: 'Pause a working job, one running a workflow step, one awaiting review or one preparing its MR: the turn, step, review, gate or check stops at once; worktree, branch, session and history stay',
    run: (s, [w = '', t = '']) => s.execution.pause(w, t),
  },
  resume: {
    name: 'resume', args: ['<workspace>', '<ticket>', '[message...]'],
    description: 'Go on with a paused job, or one waiting for a usage limit (now, before the reset), where it stopped (the turn with the message, or "Continue where you stopped."; an interrupted review, gate or session of a workflow step runs again, and the command of a workflow step that was cut off waits for you); a Task file changed meanwhile is handed on with its diff',
    run: (s, [w = '', t = '', ...words]) => s.execution.resumePaused(w, t, words.join(' ')),
  },
  restart: {
    name: 'restart', args: ['<workspace>', '<ticket>'], flags: ['--keep-files'],
    description: 'Start the ticket again from its current Task file on a fresh worktree and branch (paused, waiting_limit, aborted, failed or needs_human); the old job is archived, its branch deleted only without commits and never pushed; --keep-files copies the old worktree\'s changed and new files in first',
    run: (s, [w = '', t = ''], flags) => s.execution.restart(w, t, flags['keep-files'] === true),
  },
  handover: {
    name: 'handover', args: ['<workspace>', '<ticket>'],
    description: 'Hand over to my checkout: the job\'s branch in the workspace\'s checkout at its base, the job\'s changes as Local Changes, the commit message prefilled (ready_for_human_review; automatic with hand-over on: the workspace\'s handoff, else SF_HANDOFF=checkout)',
    run: (s, [w = '', t = '']) => s.execution.handover(w, t),
  },
  takeback: {
    name: 'takeback', args: ['<workspace>', '<ticket>'],
    description: 'Take it back: the branch back from your checkout into the job (handed_over), only while your checkout is as the factory left it',
    run: (s, [w = '', t = '']) => s.execution.takeback(w, t),
  },
  handedDone: {
    name: 'handed-done', args: ['<workspace>', '<ticket>'], flags: ['--merged'],
    description: 'I opened the MR myself: the job is pushed once origin has the branch with your changes (handed_over); --merged (Merged — archive): you merged the changes (any way, the branch may be gone): the job (ready_for_human_review, handed_over or pushed) is marked merged and archived without asking origin',
    run: (s, [w = '', t = ''], flags) => (flags.merged === true ? s.execution.markMerged(w, t) : s.execution.handedDone(w, t)),
  },
  abort: {
    name: 'abort', args: ['<workspace>', '<ticket>'], flags: ['--discard'],
    description: 'End the job; the worktree stays (its path is printed); --discard removes the worktree and the branch',
    run: (s, [w = '', t = ''], flags) => s.execution.abort(w, t, flags.discard === true),
  },
  reset: {
    name: 'reset', args: ['<workspace>', '<ticket>'],
    description: 'End the session, remove the worktree and archive the job; the branch is untouched. For a completed workflow: the record is archived and any remaining worktree and branch stay in place',
    run: (s, [w = '', t = '']) => s.execution.reset(w, t),
  },
  bugLink: {
    name: 'bug link', args: ['<workspace>', '<ticket-or-mr>', '<bug-id>'], flags: ['--reported <time>'], requiredFlags: ['reported'],
    description: 'Link a reported bug to a Task\'s first landing',
    run: (s, [w = '', origin = '', bug = ''], { reported }) => s.execution.linkBug(w, origin, bug, typeof reported === 'string' ? reported : ''),
  },
  screenshotsConfirm: {
    name: 'screenshots confirm', args: ['<workspace>', '<ticket>', '<sha256>'],
    description: 'Confirm the differences of the job\'s current paired screenshots, named by the SHA-256 of their result (the refusal names the current one); automatic landing waits for it',
    run: (s, [w = '', t = '', sha256 = '']) => s.execution.confirmScreenshots(w, t, sha256, 'cli'),
  },
  skills: {
    name: 'skills', args: [], openWhileUpdating: true,
    description: 'The installed skills (~/.agents/skills): source, updated, on or - for the coordinator, and description; then the steps of each workspace that use each, and the listed skills that are not installed',
    run: async () => skillsView(),
  },
  ...COORDINATOR_COMMANDS,
  ...NORMS_COMMANDS, ...CHECKS_COMMANDS, ...VISION_COMMANDS,
  ...FINDINGS_COMMANDS,
  ...WORKLOG_COMMANDS,

  ping: { name: 'ping', args: [], openWhileUpdating: true, run: async () => ({ pid: process.pid }) },
  serveBusy: {
    name: 'serve-busy', args: [], openWhileUpdating: true,
    run: async (s): Promise<ServeBusy> => ({ checks: s.checks.running(), handovers: s.execution.handoversRunning(), revisions: s.revisions.atWork }),
  },
  // The check and hold are atomic so an update failure preserves an existing hold.
  // Keep the queue prefix so the socket handler tells the dashboard about the change.
  queueHoldFree: {
    name: 'queue hold-free', args: ['<reason>'],
    run: (s, [reason = '']) => s.queue.changeHold((hold) => {
      if (!hold.held) {
        [hold.held, hold.hold_reason] = [true, reason];
      }
      return { held: true, hold_reason: hold.hold_reason };
    }),
  },
  digestRun: {
    name: 'digest-run', args: [],
    run: async (s) => {
      const { id, path, cost_usd } = await s.digests.run('manual');
      return { id, path, cost_usd };
    },
  },
  digestLatest: {
    name: 'digest-latest', args: [], openWhileUpdating: true,
    run: async (s) => {
      const latest = await s.digests.latest();
      return latest === undefined ? { digest: null } : { digest: latest.id, period: latest.period, counts: latest.counts, error: latest.error };
    },
  },
  mcpPort: {
    name: 'mcp-port', args: [], openWhileUpdating: true,
    run: async (s) => {
      const port = s.mcpPort();
      if (port === undefined) {
        throw new FactoryError('serve_starting', 'sf serve has not opened its MCP endpoint yet.');
      }
      return { port };
    },
  },
  check: {
    name: 'check', args: ['<workspace>', '<ticket>', '[offset]', '[max_bytes]'], openWhileUpdating: true, testOnly: true,
    run: (s, [w = '', t = '', ...page]) => {
      const [offset, maxBytes] = page.map(Number);
      return s.execution.check(w, t, offset, maxBytes);
    },
  },
  fix: {
    name: 'fix', args: ['<workspace>', '<ticket>', '<content>'], testOnly: true,
    run: (s, [w = '', t = '', content = '']) => s.execution.requestFix(w, t, content),
  },
  clean: {
    name: 'clean', args: ['<workspace>', '<ticket>', '[sensitive...]'], testOnly: true,
    run: (s, [w = '', t = '', ...sensitive]) => s.execution.markClean(w, t, sensitive),
  },
} satisfies Record<string, Command>;

// Table order sets help order.
export const COMMAND_LIST: readonly Command[] = Object.values(COMMANDS);

export const socketName = (command: Command): string => command.name.replaceAll(' ', '-');

const CLI_COMMANDS = COMMAND_LIST.filter((command) => command.description !== undefined);

const flagName = (spec: string): string => (spec.split(' ')[0] ?? '').slice(2);

function argumentText(command: Command): string {
  return [...command.args, ...(command.flags ?? []).map((flag) => (command.requiredFlags?.includes(flagName(flag)) === true ? flag : `[${flag}]`))].join(' ');
}

export function usageLine(command: Command): string {
  const text = argumentText(command);
  return `${`  sf ${command.name}${text === '' ? '' : ` ${text}`}`.padEnd(54)}  ${command.description ?? ''}`;
}

export const usageLines = (): string[] => CLI_COMMANDS.map(usageLine);

export function usageMessage(command: Command): string {
  const text = argumentText(command);
  return text === '' ? `${command.name} takes no arguments.` : `${command.name} needs ${text}.`;
}

const rest = (token: string): boolean => token.endsWith('...>') || token.endsWith('...]');
const optional = (token: string): boolean => token.startsWith('[');

function fits(tokens: readonly string[], args: readonly string[]): boolean {
  const required = tokens.filter((token) => !optional(token)).length;
  const most = tokens.some(rest) ? Infinity : tokens.length;
  return args.length >= required && args.length <= most
    && tokens.every((token, index) => !token.includes('|') || index >= args.length || token.split('|').includes(args[index]!));
}

export function checkName(name: string | undefined): string {
  if (name === undefined) {
    throw new UsageError('a workspace name is required.');
  }
  if (!WORKSPACE_NAME_PATTERN.test(name)) {
    throw new FactoryError('invalid_name', `workspace name must be ${WORKSPACE_NAME_DESCRIPTION}.`);
  }
  return name;
}

function checkTicket(ticket: string): string {
  if (!TICKET_PATTERN.test(ticket)) {
    throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
  }
  return ticket;
}

export function checkJob(args: readonly string[], command: string): [string, string] {
  const [workspace, ticket] = args;
  if (workspace === undefined || ticket === undefined) {
    throw new UsageError(`${command} needs <workspace> <ticket>.`);
  }
  return [checkName(workspace), checkTicket(ticket)];
}

function wholeNumber(value: string, what: string): void {
  if (!/^\d+$/.test(value)) {
    throw new UsageError(`${what} must be a whole number.`);
  }
}

export function checkArgs(command: Command, argv: readonly string[]): { args: string[]; flags: Flags } {
  let args = [...argv];
  let flags: Flags = {};
  const flagSpecs = (command.flags ?? []).map((spec) => {
    const [flag = '', value] = spec.split(' ');
    return { name: flagName(spec), flag, value };
  });
  if (flagSpecs.length > 0) {
    const options = Object.fromEntries(flagSpecs.map(({ name, value }) => [name, { type: value === undefined ? 'boolean' as const : 'string' as const }]));
    try {
      ({ positionals: args, values: flags } = parseArgs({ args, allowPositionals: true, strict: true, options }));
    } catch (error) {
      throw (error as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS') === true ? new UsageError((error as Error).message) : error;
    }
  }
  if (!fits(command.args, args)) {
    throw new UsageError(usageMessage(command));
  }
  for (const name of command.requiredFlags ?? []) {
    if (flags[name] === undefined) {
      throw new UsageError(`--${name} is required.`);
    }
  }
  for (const { name, flag, value } of flagSpecs) {
    const given = flags[name];
    if (typeof given !== 'string') {
      continue;
    }
    if (value === 'N') {
      wholeNumber(given, flag);
    } else if (value === '<workspace>') {
      checkName(given);
    } else if (value === '<ticket>') {
      checkTicket(given);
    } else if (value === '<sha256>' && !SHA256.test(given)) {
      throw new UsageError(`${flag} must be a full sha256: 64 lowercase hexadecimal digits.`);
    }
  }
  command.args.forEach((token, index) => {
    const arg = args[index];
    if (arg === undefined) {
      return;
    }
    if (token === '<workspace>' || token === '[workspace]') {
      checkName(arg);
    } else if (token === '<ticket>') {
      checkTicket(arg);
    } else if (token === '<N>') {
      wholeNumber(arg, 'N');
    }
  });
  const refusal = command.refuse?.(args, flags);
  if (refusal !== undefined) {
    throw new UsageError(refusal);
  }
  return { args, flags };
}

// Unknown top-level names return undefined. Incomplete or unknown subcommands can throw UsageError.
export function cliCommand(argv: readonly string[]): { command: Command; args: string[] } | undefined {
  const [first, second] = argv;
  const group = CLI_COMMANDS.filter((command) => command.name.split(' ')[0] === first);
  if (group.length === 0) {
    return undefined;
  }
  // Match a named subcommand before falling back to the bare command.
  const single = group.find((command) => command.name === first && !group.some((sub) => sub.name === `${first} ${second}`));
  if (single !== undefined) {
    return { command: single, args: argv.slice(1) };
  }
  const sub = group.find((command) => command.name === `${first} ${second}`);
  if (sub === undefined) {
    const words = group.map((command) => command.name.slice(`${first} `.length));
    const choice = words.length === 1 ? words[0] : `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`;
    throw new UsageError(second === undefined ? `${first} needs ${choice}.` : `unknown ${first} command "${second}".`);
  }
  return { command: sub, args: argv.slice(2) };
}

export function socketCommand(name: string): Command | undefined {
  return COMMAND_LIST.find((command) => socketName(command) === name);
}

export type Result = Record<string, unknown>;
export interface Answer {
  lines: string[];
  // A failed answer exits 1 by default.
  failed: boolean;
  exitCode?: number;
}

function resultLines(result: Result): string[] {
  const show = (value: unknown): string => (typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value));
  return Object.entries(result).map(([key, value]) => `${key}: ${show(value)}`);
}

function queueLines(view: QueueView & { landing_updates_off?: true; to_install?: ToInstall }): string[] {
  const due = view.to_install;
  const ref = (row: { workspace: string; ticket: string }): string => `${row.workspace}/${row.ticket}`;
  const lines = [
    `limit: ${view.max_running} job${view.max_running === 1 ? '' : 's'} at once`,
    `running: ${view.running}`,
    `held: ${view.held ? `yes${view.hold_reason !== null ? ` (${view.hold_reason})` : ''}` : 'no'}`,
    ...(view.landing_updates_off === true ? ['Landing updates are off.'] : []),
    ...(due !== undefined ? [`Not installed yet: ${due.tickets.join(', ')}, landed since ${localTime(due.since)?.slice(0, 16) ?? due.since}; ${due.waits_for ?? 'the update starts now'}.`] : []),
    // A parked job holds the queue even after a manual release.
    ...(view.limit_hold !== null ? [`usage limit: ${view.limit_hold.parked} parked job${view.limit_hold.parked === 1 ? ' holds' : 's hold'} the queue${view.limit_hold.resets_at !== null ? `, resets at ${localTime(view.limit_hold.resets_at)}` : ''}`] : []),
    `on limit reset: ${view.on_limit}`,
    `next: ${view.next_text ?? (view.next !== null ? ref(view.next) : 'nothing ready')}`,
  ];
  lines.push(view.entries.length === 0 ? 'queue: empty' : 'queue:');
  for (const entry of view.entries) {
    const waits = entry.waits_for.map((dep) => `${ref(dep)} (${dependencyWord(dep.state)})`).join(', ');
    const plan = [...(entry.force ? ['forced (Start anyway)'] : []), ...(entry.plan_reason !== null ? [entry.plan_reason] : [])].map((part) => `  ${part}`).join('');
    const retry = entry.retry !== null ? `  start failed (${entry.retry.code}); next try ${localTime(entry.retry.at)?.slice(11, 16) ?? entry.retry.at}` : '';
    lines.push(`  ${entry.position}. ${ref(entry)}${waits !== '' ? `  waits for ${waits}` : ''}${retry}${plan}`);
  }
  if (view.errors.length > 0) {
    lines.push('start failed:');
    for (const error of view.errors) {
      lines.push(`  ${ref(error)}  ${error.code}: ${error.message}`);
    }
  }
  return lines;
}

const NO_MR_LINK = 'No merge request link: the origin URL could not be parsed. Open the merge request for the branch above.';

function approved(result: Result): Answer {
  const failed = result.state === 'needs_human' || (result.state === 'handed_over' && result.error !== undefined);
  const noLink = result.state === 'pushed' && result.link === undefined;
  return {
    lines: [...resultLines(result), ...(failed ? ['The push failed; fix it and run sf approve again.'] : noLink ? [NO_MR_LINK] : [])],
    failed: result.state !== 'pushed',
  };
}

// A Retry reply with an iteration reports the job state and exits 0 even if the job stops.
// A push retry succeeds only if the branch was pushed.
function retried(result: Result): Answer {
  const lines = resultLines(result);
  if ('iteration' in result) {
    return { lines, failed: false };
  }
  if (result.state !== 'pushed') {
    return { lines: [...lines, 'The push failed; fix it and run sf retry again.'], failed: true };
  }
  return { lines: [...lines, ...(result.link === undefined ? [NO_MR_LINK] : [])], failed: false };
}

function mergeRequestShown(command: Command, result: Result): Answer {
  const mr = result.mr as { number: number; url: string; state: string; reused?: boolean; merge_commit?: string | null } | undefined;
  const error = result.error as { code: string; message: string } | undefined;
  const lines: string[] = [`state: ${String(result.state)}`, `branch: ${String(result.branch)}`];
  if (command === COMMANDS.mrCreate) {
    if (typeof result.title === 'string') {
      lines.push(`title: ${result.title}`);
    }
    if (mr !== undefined) {
      lines.push(`merge request: #${mr.number} ${mr.reused === true ? 'already open, reused' : 'opened'}`, `url: ${mr.url}`);
    }
    if (error !== undefined) {
      lines.push(result.state === 'pushed'
        ? `The branch is pushed, but the merge request was not opened: ${error.code}: ${error.message}`
        : `The push failed: ${error.code}: ${error.message}`);
    }
  } else if (command === COMMANDS.mrMerge && mr !== undefined) {
    lines.push(`merge request: #${mr.number} merged`, ...(typeof mr.merge_commit === 'string' ? [`merge commit: ${mr.merge_commit}`] : []), `url: ${mr.url}`);
    // A job that continues another branch pushes that branch, so show its deletion separately.
    const remote = result.remote_branch as { name: string; outcome: 'deleted' | 'gone' | 'kept'; reason?: string } | undefined;
    if (remote !== undefined) {
      const said = { deleted: 'deleted', gone: 'already gone', kept: `kept: ${remote.reason}` };
      lines.push(`remote branch: ${remote.name} ${said[remote.outcome]}`);
    }
  } else if (command === COMMANDS.mrStatus) {
    // The branch lookup runs when the job has no saved MR. A count of zero is a lookup result.
    const found = result.found as { count: number } | undefined;
    if (found !== undefined) {
      lines.push(found.count === 0 ? `No open merge request for branch ${String(result.branch)}.`
        : `Found by branch ${String(result.branch)}${found.count > 1 ? ` (newest of ${found.count} open)` : ''}`);
    }
    const status = result.status as { number: number; url: string; state: string; draft: boolean; mergeable: boolean | null; reason?: string; checks?: string; merge_commit?: string } | undefined;
    lines.push(...(status === undefined ? [] : [
      `merge request: #${status.number} ${status.state}${status.draft ? ' (draft)' : ''}`,
      `url: ${status.url}`,
      ...(status.state === 'open' ? [`mergeable: ${status.mergeable === null ? 'not known yet' : status.mergeable ? 'yes' : 'no'}`] : []),
      ...(status.reason !== undefined && status.state === 'open' ? [`reason: ${status.reason}`] : []),
      ...(status.checks !== undefined ? [`checks: ${status.checks}`] : []),
      ...(status.merge_commit !== undefined ? [`merge commit: ${status.merge_commit}`] : []),
    ]));
  }
  return { lines, failed: error !== undefined };
}

function openRequestLines(result: Result): string[] {
  const requests = result.merge_requests as OpenRequest[];
  return requests.length === 0 ? ['No open merge requests.'] : requests.map((mr) => `!${mr.number}  ${mr.source} → ${mr.target}  ${mr.author}  ${mr.title}`);
}

const threadPlace = (thread: ReviewThread): string => (thread.path === null ? 'general' : thread.line === null ? thread.path : `${thread.path}:${thread.line}`);

function threadLines(result: Result): string[] {
  const threads = result.threads as ReviewThread[];
  if (threads.length === 0) {
    return ['No review comments.'];
  }
  return threads.flatMap((thread, index) => [
    ...(index > 0 ? [''] : []),
    `${threadPlace(thread)}${thread.resolved === null ? '' : thread.resolved ? '  resolved' : '  open'}`,
    ...thread.comments.flatMap((comment) => [`  ${comment.author}${comment.created_at !== '' ? `  ${comment.created_at}` : ''}`, ...comment.body.split('\n').map((line) => `    ${line}`.trimEnd())]),
  ]);
}

const NOTHING_MADE = 'The job had made no worktree and no branch; what stands in their place is untouched.';

function abortedLines(result: Result, flags: Flags): string[] {
  if (result.error !== undefined) {
    return [];
  }
  if (result.nothing_made === true) {
    return [NOTHING_MADE];
  }
  return flags.discard === true ? [] : [result.worktree === null ? 'The branch is left as it is.' : `The branch and its worktree are left as they are: ${String(result.worktree)}`];
}

const ANSWERS = new Map<Command, (result: Result, flags: Flags) => Answer>([
  [COMMANDS.queueList, (result) => ({ lines: queueLines(result as unknown as QueueView), failed: false })],
  [COMMANDS.approve, approved],
  [COMMANDS.planRefresh, (result) => ({ lines: [...resultLines(result), result.changed === true ? 'Jira plan refreshed.' : 'Jira plan unchanged.'], failed: false })],
  [COMMANDS.retry, retried],
  [COMMANDS.mrCreate, (result) => mergeRequestShown(COMMANDS.mrCreate, result)],
  [COMMANDS.mrMerge, (result) => mergeRequestShown(COMMANDS.mrMerge, result)],
  [COMMANDS.mrStatus, (result) => mergeRequestShown(COMMANDS.mrStatus, result)],
  [COMMANDS.mrList, (result) => ({ lines: openRequestLines(result), failed: false })],
  [COMMANDS.mrComments, (result) => ({ lines: threadLines(result), failed: false })],
  ...DECISION_ANSWERS,
  [COMMANDS.skills, (result) => ({ lines: skillsLines(result as unknown as SkillsView), failed: false })],
  ...COORDINATOR_ANSWERS,
  ...NORMS_ANSWERS, ...CHECKS_ANSWERS, ...VISION_ANSWERS, ...FINDINGS_ANSWERS,
  ...WORKLOG_ANSWERS,
  [COMMANDS.abort, (result, flags) => ({ lines: [...resultLines(result), ...abortedLines(result, flags)], failed: result.error !== undefined })],
  [COMMANDS.restart, (result) => ({
    lines: [...resultLines(result), result.branch_deleted === null ? 'The old job is archived; it had no branch to delete.' : 'The old job is archived and its branch deleted (no commits, never pushed).'],
    failed: false,
  })],
  [COMMANDS.reset, (result) => ({
    lines: [...resultLines(result), result.completed === true ? 'The completed workflow was archived.'
      : result.checkout === 'unavailable' ? 'The workspace is not registered (or its checkout is gone): only the job record was archived; nothing in Git was touched.'
        : result.nothing_made === true ? NOTHING_MADE : 'The worktree is removed; the branch is untouched.'],
    failed: false,
  })],
]);

export function answerLines(command: Command, result: Result, flags: Flags): Answer {
  return ANSWERS.get(command)?.(result, flags) ?? { lines: resultLines(result), failed: false };
}
