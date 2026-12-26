// The fixed block the factory appends to every prompt it sends to the Implementer: the factory's
// rules and the Report template, which the Implementer cannot read anywhere else; and the prompts
// of the MR text turn and the conflict turn at Clean; the Task check's prompt; the user's messages
// as the prompts of the sessions that read a change hold them.
import type { CheckChain, PreparedPoint } from './builds-on.js';
import { checkDecisionLines, type DecisionDocs } from './decisions.js';
import type { UserMessage } from './job-stream.js';
import { SEVERITIES, SEVERITY_DEFINITIONS, type Severity } from './review.js';
import { askedTitle, DEFAULT_MR_FORM, hasTesting, type MrForm, titleTypes } from './mr-form.js';
import { MAX_HEADER_CHARS, MR_READER_RULE, MR_TESTING_RULE } from './rules.js';
import type { StepReading } from './plan-steps.js';
import { SKILL_BLOCKS_LINE } from './skills.js';
import type { CheckFinding } from './task-check.js';
import { TASK_DIR } from './task-file.js';

// The tests line of FACTORY_PROMPT_RULES, and the one that replaces it when the workspace has a test
// command: the factory then runs the whole suite itself at Clean, so the Implementer does not, even
// where a recurring check or the Task's Acceptance names it.
const OWN_SUITE_TESTS_LINE = "- While working, run the tests of the files you change; run the repository's full test suite once, before the report.";
const FACTORY_SUITE_TESTS_LINE = "- While working, run the tests of the files you change and of the code that calls them; do not run the repository's whole test suite, even where a recurring check or the Task's Acceptance names it: the factory runs it itself once the reviews are clean, and a failure comes back to you as a Tests Fix.";

export const FACTORY_PROMPT_RULES = `Rules from the Software Factory:
- Do not commit, stage, stash, push or switch branches; the factory handles Git after review.
- Do not edit .software-factory/<ticket>.md; the Context owner owns it.
- Write your own changes to files with Edit and Write only, never through an inline script, \`sed -i\` or a shell redirection: the factory checks every Edit and Write. Running the repository's own tools (formatter, code generator, package manager) is fine.
- At the start of every turn, write the turn's steps as a checklist in .software-factory/<ticket>.steps.md: 3 to 12 lines \`- [ ] step\` (in a Fix turn, the fixes). Tick a step \`- [x]\` as soon as it is done, and keep the file current.
${OWN_SUITE_TESTS_LINE}
- Run every command in the foreground and wait for it; give a long one a timeout (up to 60 minutes). Never run a command in the background or a loop that waits for a file.
- End your turn with a report in this form, as your last message:
  # Report: <ticket>, iteration <N>
  ## Done        (what was built or changed, by responsibility)
  ## Checks      (each command run with its result; "not run" and why, when not run)
  ## Open questions   ("None." when there are none)
  ## Fix N items (only when answering a Fix section: one row per item, by its id: | R7 | fixed / contested / escalated / left | <evidence or note> |)
- Answer each Fix item: fixed; contested only with evidence a reviewer can check without you (a path:line in the worktree, a test name, a §section of the Task file, or the user's own message to this job quoted as: user message "<its exact words, at least 8 characters>"), else it reads as open; escalated only when it turns on something only the user knows, outside the repository and the Task file (the note is the question); left for nits only. An item that conflicts with the Task file only because the user's message asked for what you did is contested with that message, never escalated.
- When a skill needs a fixed point, it is the base commit <base>, and the change is the uncommitted worktree against it; the spec is the Task file; there is no issue tracker. Never ask the user; where a skill's step conflicts with these rules (commit, push, ask), these rules win.`;

// The line of factoryPrompt that names the Task's images; the job stream recognises it.
export function imagesLine(dir: string, names: readonly string[]): string {
  return `The Task's images are in ${dir}: ${names.join(', ')}. Read them when you need them.`;
}

// first: the command or the user's message; iteration: the number of the iteration to be published.
// images: the job's images, dir the absolute path of their folder in the worktree; with
// any, one line names them before the rules. base: the job's base commit, null when it has none.
// testCommand: the job's workspace has a test command; the tests line then leaves the whole suite to
// the factory.
export function factoryPrompt(first: string, ticket: string, iteration: number, images?: { dir: string; names: string[] }, base: string | null = null, testCommand = false): string {
  const line = images !== undefined && images.names.length > 0 ? `${imagesLine(images.dir, images.names)}\n\n` : '';
  const block = testCommand ? FACTORY_PROMPT_RULES.replace(OWN_SUITE_TESTS_LINE, FACTORY_SUITE_TESTS_LINE) : FACTORY_PROMPT_RULES;
  const rules = block.replaceAll('<ticket>', ticket).replace('<N>', String(iteration)).replace('<base>', base ?? 'the commit your branch started from');
  return `${first}\n\n${line}${rules}`;
}

// The cost record of an iteration (meta.json) the next one is measured from.
export interface CostMark {
  cost_usd_total: number | null;
  // Absent in a meta.json written without it.
  session_id?: string | undefined;
}

// A cost in dollars rounded to millionths.
export function roundUsd(usd: number): number {
  return Math.round(usd * 1e6) / 1e6;
}

// This iteration's cost from the SDK's cumulative total of session sessionId, plus carried (the spend
// of sessions a fresh fix round ended after their last published iteration). The previous
// iteration's total is subtracted when it is of the same session (a previous meta.json without
// session_id counts as the same) and not above this total; otherwise a new session started, and its
// total is this iteration's cost. Without a total, the carried spend alone (null when none).
export function iterationCost(total: number | null, previous: CostMark | undefined, sessionId: string | undefined, carried = 0): number | null {
  if (total === null) {
    return carried > 0 ? roundUsd(carried) : null;
  }
  const previousTotal = previous?.cost_usd_total ?? null;
  const sameSession = previous?.session_id === undefined || previous.session_id === sessionId;
  return roundUsd((sameSession && previousTotal !== null && total >= previousTotal ? total - previousTotal : total) + carried);
}

// One level-2 section of the Handbook, from its heading up to the next level-2 heading outside a
// fenced code block (the MR template's fence contains "## " lines of its own).
export function handbookSection(text: string, heading: string): string {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.trimEnd() === heading);
  if (start < 0) {
    throw new Error(`The handbook has no "${heading}" section.`);
  }
  let fenced = false;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.startsWith('```')) {
      fenced = !fenced;
    } else if (!fenced && line.startsWith('## ')) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join('\n').trim();
}

export interface MrPromptInput {
  ticket: string;
  branch: string;
  targetRef: string;
  targetCommit: string;
  attempt: number;
  // The error message of the previous attempt, on a retry.
  previousError?: string | undefined;
  // The loaded Handbook text; its Git rules and MR template are sent verbatim.
  handbook: string;
  // A quick fix's MR preparation: the job's MR text, to write back as it is but where the fix
  // makes it wrong; null when it could not be read; undefined otherwise, and when the job has none.
  mrText?: string | null | undefined;
  // The job's form of the title and the text; the factory's when left out.
  form?: MrForm;
  // The ### Checks lines of the factory's own runs on this change (src/test-command.ts's checksLine),
  // whether or not the form has a place for them.
  checks?: readonly string[];
}

// The note after the user's message in a quick fix's turn (sf quickfix): the fix stays small and
// away from the paths that send it to the full loop, and only fast checks run. Its first line
// (QUICK_FIX_LEAD) and its last (QUICK_FIX_END) are fixed: the Stream cuts the note
// (src/job-stream.ts) and shows the user's words alone.
export const QUICK_FIX_LEAD = 'This is a quick fix of the change the user has for review: make only the change asked above.';
export const QUICK_FIX_END = 'Report those checks in ## Checks, each with its result.';
export function quickFixNote(maxLines: number, maxFiles: number): string {
  return [
    QUICK_FIX_LEAD,
    `It goes to MR preparation without a review round only while the change since the hand-over has at most ${maxLines} added plus deleted lines in at most ${maxFiles} ${maxFiles === 1 ? 'file' : 'files'}, no binary file or submodule, no sensitive path (dependency manifests, lock files, build and CI configuration), no path the Task's may_touch names, no security-relevant path (auth, token, secret, session, sandbox and such words), no agents' instructions file (CLAUDE.md, AGENTS.md) and no path outside the Task's scope; otherwise the factory sends it through the full review loop.`,
    'Run the fast checks of the files you touched (lint, type check, unit tests), not the whole test suite.',
    QUICK_FIX_END,
  ].join('\n');
}

// The slice line of the MR text: the writer reads the keys from the Task file in its worktree.
const mrSliceRule = (heading: string): string => `If the Task file's front matter has both \`part_of:\` and \`slice: N/M\`, begin \`${heading}\` with the bullet \`- Slice N of M of <part_of>.\``;

// The section that a workspace's template puts in the place of the Handbook's "MR template".
const templateSection = (template: string): string => [
  '## MR template',
  '',
  'This workspace has its own form of the text. After the title and a blank line comes a body with the headings below, in this order and with no other ## heading. The text under each heading says what belongs there; do not copy it.',
  '<mr_template>', template.replace(/\n+$/, ''), '</mr_template>',
].join('\n');

// The paragraph on a workspace's own form of the title, the prompt's last.
const titleParagraph = (form: string, ticket: string): string => [
  `This workspace has its own form of the title. It takes the place of the header that the Git rules and the MR template name: \`${askedTitle(form, ticket)}\`. At most ${MAX_HEADER_CHARS} characters, no trailing period.`,
  ...(titleTypes(form).length > 0 ? [`\`<type>\` is one of ${titleTypes(form).join(', ')}, chosen from what the Task file asks for.`] : []),
].join(' ');

// The prompt of the MR text turn at Clean. FACTORY_PROMPT_RULES is not sent here: this turn writes
// the MR text only; the Task-file rule and the Report form are restated instead. The Handbook's
// sections go whole; what a workspace's form changes stands beside them, or in the place of a whole one.
export function mrPrompt(input: MrPromptInput): string {
  const { ticket, branch, targetRef, targetCommit, form = DEFAULT_MR_FORM, checks = [] } = input;
  const path = `${TASK_DIR}/${ticket}.mr.md`;
  const lines = [
    `MR preparation for ${ticket} on branch ${branch}. The user approved the reviewed change.`,
    `Target: ${targetRef} at ${targetCommit}.`,
    '',
  ];
  if (input.previousError !== undefined) {
    lines.push(`This is attempt ${input.attempt}. The previous attempt failed: ${input.previousError}`, '');
  }
  lines.push(
    `Your only task in this turn: write the MR text to ${path}. Its first line is the title, which is also the commit header by the Git rules below; then a blank line; then the body by the MR template below.`,
    ...(input.mrText === undefined ? [] : input.mrText === null ? ['The MR text of the change before the fix you just made could not be read: write it anew from the change.'] : [
      'This is the MR text of the change before the fix you just made. Write it back as it is, changing only what the fix makes wrong in it:',
      '<mr_text>', input.mrText.replace(/\n+$/, ''), '</mr_text>',
    ]),
    `The factory commits, rebases and pushes, not you. It commits the reviewed change as one commit on this branch; the commit message is the whole MR text: the title as the header, then the body. Then it rebases that commit onto ${targetRef}.`,
    `${MR_READER_RULE}.`,
    ...(checks.length === 0 ? [] : ['The factory ran these checks on this change and records them itself. Do not write about them, and do not name them as not checked:', ...checks]),
    ...(hasTesting(form) ? [`${MR_TESTING_RULE}.`] : []),
    mrSliceRule(form.template === null ? '## Special things to note' : form.headings[0]!),
    'Change no other file and run no Git command that changes the repository; those commands are denied.',
    `Do not edit ${TASK_DIR}/${ticket}.md; the Context owner owns it.`,
    'End your turn with a short report in this form, as your last message:',
    `  # Report: ${ticket}, MR preparation ${input.attempt}`,
    '  ## Done        (the MR title)',
    '  ## Open questions   ("None." when there are none)',
    '',
    handbookSection(input.handbook, '## Git rules'),
    '',
    form.template === null ? handbookSection(input.handbook, '## MR template') : templateSection(form.template),
    ...(form.title === DEFAULT_MR_FORM.title ? [] : ['', titleParagraph(form.title, ticket)]),
  );
  return lines.join('\n');
}

export interface ConflictPromptInput {
  ticket: string;
  targetRef: string;
  targetCommit: string;
  // The files the stopped rebase left unmerged.
  files: string[];
}

// The prompt of the conflict turn: the factory's rebase at Clean stopped and stays in progress;
// the Implementer only edits the listed files, the factory stages them and continues.
export function conflictPrompt(input: ConflictPromptInput): string {
  const { ticket, targetRef, targetCommit, files } = input;
  return [
    `The factory's rebase of ${ticket} onto ${targetRef} (${targetCommit}) stopped with conflicts in these files:`,
    ...files.map((file) => `- ${file}`),
    '',
    'Resolve the conflicts by editing these files. Keep the reviewed behaviour and the changes of the target. Leave no conflict markers: no line starting with `<<<<<<< `, `=======` or `>>>>>>> `.',
    'Run the checks of these files.',
    'Edit other files only as far as the merge needs them to build and pass. Run no Git command; the factory stages every change and continues the rebase. A file left with a marker aborts the rebase.',
    `Do not edit ${TASK_DIR}/${ticket}.md; the Context owner owns it.`,
    'End your turn with a report in this form, as your last message:',
    `  # Report: ${ticket}, conflict resolution`,
    '  ## Done        (per file: how the conflict was resolved)',
    '  ## Checks      (each command run with its result; "not run" and why, when not run)',
    '  ## Open questions   ("None." when there are none)',
  ].join('\n');
}

// The prompt of the merge conflict turn of the automatic landing's recovery
// (src/execution/auto-land-recovery.ts): the factory merged the base into the pushed branch and the
// merge stays in progress; the Implementer only edits the listed files, the factory stages them and
// commits the merge. No rebase, no amend, no force push: the branch was pushed.
export function mergeConflictPrompt(input: ConflictPromptInput): string {
  const { ticket, targetRef, targetCommit, files } = input;
  return [
    `The factory's merge of ${targetRef} (${targetCommit}) into the pushed branch of ${ticket} stopped with conflicts in these files:`,
    ...files.map((file) => `- ${file}`),
    '',
    'Resolve the conflicts by editing these files. Keep the reviewed behaviour and the changes of the target. Leave no conflict markers: no line starting with `<<<<<<< `, `=======` or `>>>>>>> `.',
    'Run the checks of these files.',
    'Edit other files only as far as the merge needs them to build and pass. Run no Git command; the factory stages every change and commits the merge. A file left with a marker aborts the merge.',
    `Do not edit ${TASK_DIR}/${ticket}.md; the Context owner owns it.`,
    'End your turn with a report in this form, as your last message:',
    `  # Report: ${ticket}, conflict resolution`,
    '  ## Done        (per file: how the conflict was resolved)',
    '  ## Checks      (each command run with its result; "not run" and why, when not run)',
    '  ## Open questions   ("None." when there are none)',
  ].join('\n');
}

// The prompt of the Task check (src/task-check.ts): what it is and how to answer, then, when the
// workspace has decision documents, how to check against them and their list (src/decisions.ts),
// the <skill> blocks of the checker's list and the <rules> block when there are any, then, for a Task
// with builds_on whose chain is not all merged, the <builds_on_task> blocks of the Tasks it builds on
// (src/builds-on.ts: checkChain; nearest first, the ones the cap left out named and taken as given),
// then the Task file. Nothing else: no conversation, job, review or ledger. Without a chain the
// prompt has neither the blocks nor their lines. With prepared (the checkout is at the prepared
// commit of the ticket the Task builds on) the chain is not read: the second line says the checkout
// holds that ticket's change, and a "- Builds on:" line after the Codebase line says to check the
// claims about it against the checkout, a path:line that only moved being a nit.
//
// With followUp (a follow-up check, src/task-check.ts) it is the same prompt plus the follow-up
// lines after the verdict line and, before <task_file>, the <previous_findings> block (each finding
// of the previous check as F<n>, in its order) and the <task_file_diff> block (the unified diff from
// the text that check read to the current one).
//
// With step (a workspace's step that reads the plan beside the check, src/plan-steps.ts) its opening takes
// the place of the check's, and its lines that of every line from the paraphrase to the verdict but the
// "- Builds on:" ones, which stay as they are, as does everything else.
export function checkPrompt(
  ticket: string, task: string, rules = '', skills = '', decisions?: DecisionDocs, chain?: CheckChain, prepared?: Pick<PreparedPoint, 'ticket' | 'commit'>, followUp?: FollowUpContext, step?: StepReading,
): string {
  const ofCheck = (...lines: string[]): string[] => (step === undefined ? lines : []);
  const built = prepared === undefined ? chain ?? [] : [];
  const leftOut = built.filter((item) => item.text === null).map((item) => item.ticket);
  return [
    step?.opening ?? `Readiness check of the Task file of ticket ${ticket}, before an Implementer builds it. You check; you change nothing.`,
    prepared !== undefined
      ? `The current directory is a checkout of the repository the Task is about, at the commit the Implementer starts from: the change of ${prepared.ticket}, which this Task builds on (\`builds_on\` in the front matter), as its job prepared it (commit ${prepared.commit.slice(0, 12)}), on top of the Task's base; that change is not merged yet. Your tools are Read, Grep and Glob, inside this directory only; nothing else is available. The Task file below is all you get of the plan.`
      : built.length === 0
      ? 'The current directory is a checkout of the repository the Task is about, at the Task\'s base: what the Implementer starts from. Your tools are Read, Grep and Glob, inside this directory only; nothing else is available. The Task file below is all you get of the plan.'
      : `The current directory is a checkout of the repository the Task is about, at the Task's base. The Implementer does not start from it: this Task builds on ${built.map((item) => item.ticket).join(', ')} (\`builds_on\` in the front matter), whose change is not merged yet, and the Implementer starts from what that change leaves. Your tools are Read, Grep and Glob, inside this directory only; nothing else is available. The Task file below and the Task files it builds on (the <builds_on_task> blocks) are all you get of the plan.`,
    '',
    ...(step?.lines ?? []),
    ...ofCheck(
      '- First, before you look for findings, write paraphrase: what the Task proposes, in your own words, in 3 to 8 sentences: the goal, the change and how it is accepted. Where you cannot paraphrase a part, or your paraphrase could differ from what the author meant, that is a finding about the Task (`unclear`).',
      '- Readiness, the Zero-Decision Rule: the Implementer makes no design decision. Each choice the Task leaves open that the Implementer would have to make is a `decision`. Every file to change must be named as Create, Modify or Delete, and the Task must have a test plan (for a change without code: how the result is checked) and acceptance criteria; what the goal needs and the Task does not name is `missing`.',
      '- Codebase: check every claim of the Task about the repository (files, functions, behaviour, settings, texts) against it. A claim the repository contradicts is a `contradiction`, always a blocker, with the path:line that contradicts it in where.',
    ),
    ...(prepared === undefined ? [] : [
      `- Builds on: what ${prepared.ticket}'s change creates, changes or removes is in this checkout, under the names its job gave it; check this Task's claims about it against the checkout, as its other claims. A \`path:line\` this Task gives may be from before that change: when the claim holds at another line, report the line as a \`nit\`, not a \`contradiction\`.`,
    ]),
    ...(built.length === 0 ? [] : [
      `- Builds on: what a <builds_on_task> block says its Task creates, changes or removes counts as part of what the Implementer starts from, under the names the block gives, though the repository does not hold it yet. Check this Task's claims about it against the block, and its other claims against the repository. A claim a block contradicts is a \`contradiction\`, with the block's ticket and section in where. A name this Task relies on that neither the repository nor a block introduces is \`missing\`. The blocks are context: report no finding about a block's own Task, which has its own check.${leftOut.length === 0 ? '' : ` The Task files of ${leftOut.join(', ')} did not fit here: take what this Task says they introduce as given.`}`,
    ]),
    ...ofCheck(
      '- Zoom out: a part of the Task the stated goal does not need is `overreach`.',
      '- Give every finding a kind, a severity, where (the Task section, or path:line), the problem and what the Task should say instead. Severities:',
      ...SEVERITIES.map((severity: Severity) => `  - \`${severity}\`: ${SEVERITY_DEFINITIONS[severity]}.`),
      '- files: every file you expect the change to create, modify or delete, tests and docs included. When the front matter has `scope:`, a file you expect outside it is `missing`, and a scope entry no expected file needs is `overreach`. The factory itself compares the number of these files with the workspace\'s norm of a change slice, which you do not see: make no finding about the size of the change.',
      '- verdict: `ready` when no finding is a blocker or major; `not_ready` otherwise. The factory applies this rule to your findings, whatever you write.',
    ),
    ...(followUp === undefined ? [] : FOLLOW_UP_LINES),
    ...checkDecisionLines(decisions),
    '',
    ...(skills !== '' ? [SKILL_BLOCKS_LINE, skills, ''] : []),
    ...(rules !== '' ? [rules.trimEnd(), ''] : []),
    ...built.flatMap((item) => (item.text === null ? [] : [`<builds_on_task ticket="${item.ticket}" path="${item.path}">`, item.text.trimEnd(), '</builds_on_task>', ''])),
    ...(followUp === undefined ? [] : followUpBlocks(followUp)),
    `<task_file path="${TASK_DIR}/${ticket}.md">`,
    task.trimEnd(),
    '</task_file>',
  ].join('\n');
}

// What a follow-up check is given of the previous check: its findings, in order (F1, F2, ...), and
// the unified diff from the Task text it read to the current one.
export interface FollowUpContext {
  findings: readonly CheckFinding[];
  diff: string;
}

// The follow-up check's own instructions (checkPrompt with followUp).
export const FOLLOW_UP_LINES: readonly string[] = [
  '- Follow-up: an earlier check of this Task file found the problems in <previous_findings>, numbered F1, F2, …; the Task file was revised since, and <task_file_diff> is the unified diff from the text that check read to the current Task file below.',
  '- previous: for each previous finding, decide whether the current Task file resolves it, verifying against the repository as for any claim, and answer it with its id, `resolved` or `open`, and a note saying why. A finding you cannot verify as resolved is `open`.',
  '- Review every changed part and what it affects as rigorously as a full check: the changed lines, the parts of the Task they bear on, and what they name in the repository.',
  '- Raise any other problem you notice anywhere in the Task file, changed or not. Unchanged parts the previous check passed need no fresh audit.',
  '- previous_id: on each finding, the F<n> of the previous finding it restates (when that finding is still open, possibly reworded or with another severity), or null for a new one. A previous finding you answer `open` and restate under no previous_id is kept as it was.',
];

// The <previous_findings> and <task_file_diff> blocks of a follow-up check's prompt.
function followUpBlocks(followUp: FollowUpContext): string[] {
  return [
    '<previous_findings>',
    ...followUp.findings.flatMap((item, index) => [
      `F${index + 1} (kind: ${item.kind}, severity: ${item.severity}, where: ${item.where})`,
      `  problem: ${item.problem}`,
      `  expected: ${item.expected}`,
    ]),
    '</previous_findings>',
    '',
    '<task_file_diff>',
    followUp.diff.trimEnd(),
    '</task_file_diff>',
    '',
  ];
}

// The caps of <user_decisions>, in characters: one message's text, and all the texts sent.
export const MAX_USER_MESSAGE_CHARS = 4000;
export const MAX_USER_DECISIONS_CHARS = 16000;

// A text cut to at most limit characters, the last one "…", without splitting a surrogate pair (as
// cut in src/job-stream.ts).
function cutText(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  let end = limit - 1;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}…`;
}

// The rule on <user_decisions> of every prompt that holds it, a line's first sentence: the reviewers'
// (src/review.ts), the last review's and an own step's (src/last-review.ts) and the simplification
// pass's (src/simplify.ts) each go on with what it means for them.
export const USER_DECISIONS_RULE = "- The user's messages to the job (<user_decisions>, below) are the user's decisions: where one and the Task file disagree, the message wins, and a later message wins over an earlier one.";

// The lines inside those prompts' <user_decisions>: one <user_message> per message,
// oldest first, each text cut to MAX_USER_MESSAGE_CHARS; the newest messages whose texts fit in
// MAX_USER_DECISIONS_CHARS (the newest always), after a line counting the older ones left out;
// "None." without messages. Every "</user_" in a text, in any case, is written "<\/user_", so a
// message can close neither its <user_message> nor the <user_decisions> block early.
export function userDecisionLines(messages: UserMessage[]): string[] {
  if (messages.length === 0) {
    return ['None.'];
  }
  const texts = messages.map((message) => cutText(message.text.trimEnd().replace(/<\/(user_)/giu, '<\\/$1'), MAX_USER_MESSAGE_CHARS));
  // The newest is always kept; then older ones while they fit, up to the first that does not.
  let first = texts.length - 1;
  let size = texts[first]!.length;
  while (first > 0 && size + texts[first - 1]!.length <= MAX_USER_DECISIONS_CHARS) {
    first -= 1;
    size += texts[first]!.length;
  }
  const lines = first === 0 ? [] : [`(${first} earlier ${first === 1 ? 'message is' : 'messages are'} left out; the job's Stream has them.)`];
  for (let index = first; index < messages.length; index += 1) {
    const { iteration, at } = messages[index]!;
    lines.push(`<user_message iteration="${iteration}"${at !== null ? ` at="${at}"` : ''}>`, texts[index]!, '</user_message>');
  }
  return lines;
}

// The prompt of the morning digest: the rules, today's date and the Git data of every
// workspace, with the factory's jobs for My daily, as JSON (src/digest-run.ts builds it, capped at 150,000 characters). The model has no
// tools but the structured output.
export function digestPrompt(today: string, language: string, data: unknown): string {
  return [
    'You write the user\'s morning digest of their repositories and a draft of their stand-up ("my daily"), from the Git data and the factory\'s jobs below only. You have no tools besides the structured output.',
    '',
    'Rules:',
    `- Facts only from the data. Mark a guess with the word for "likely" in ${language}. Problems and plans are suggestions, never facts.`,
    `- Short, plain sentences in ${language}, one fact per sentence. Ticket keys and people's names stay as they are. Unless ${language} is English, no English word in any script in a text (a transliteration counts as English), except ticket keys, people's names and product names.`,
    `- Every text of the output is an object {"text", "en"}: text in ${language} under these rules; en the same content in plain English, with ticket keys, people's names and product names unchanged and the same rules on SHAs, branch names and Git words. When ${language} is English, en repeats text. The rule on English words applies to text only. A daily item's tickets is a list of plain keys, not a text.`,
    '- In headline, problem, what, impact_on_me, by_workspace and for_me: no commit SHAs, no branch names, no counts of commits ahead or behind, and a file path only when the reader must open that file; the page shows the SHAs and branch names beside them. Name a piece of work by its ticket key and a topic of two to five words. Say what changed for the product\'s users or for the team, and what I have to do, in plain words.',
    '- When a workspace\'s description and its Git data disagree, the data wins.',
    '- "I", "me" and "mine" are the user: the entries with mine: true.',
    '- repos: one per workspace with followed: true, in the order of the data, with its name. headline: one or two plain sentences: what happened and where the work is heading. merged: one per landed entry, sha: its sha exactly as given, problem: the problem it solves, in one plain sentence. branches: one per live branch that has not landed, ref: its name exactly as given, what: what is going on there, in one plain sentence. impact_on_me: per affected ticket of mine, what I have to do and why, e.g. "ABC-124 (the read-only superclasses) needs the latest changes; the translations changed on both sides, so expect a conflict there" (from overlap and hit_by: the same files changed by what landed; from behind: my work needs the latest changes; the same ticket in another workspace of the same app). One item per ticket, never one per file or commit. A branch of mine that likely landed already is one item: "likely done; the branch can go". [] when there are none.',
    '- cross_repo: only between workspaces of the same app (see apps), at most 6, the most relevant for me first. ticket: one ticket key, or two keys of one feature joined by " + ". by_workspace: one short sentence per workspace of the app, keyed by its name. for_me: what it means for me, with text and en both "" when nothing. [] when no ticket spans two workspaces of one app.',
    '- dailies: one per entry of daily (an app where I have commits, the factory\'s jobs or live branches), with its app and workspaces as given. A daily is what I say at the team\'s stand-up, to colleagues and a product owner who do not read Git.',
    '- In problems, plan and next, name a piece of work by its ticket key exactly as in the data and a topic of two to five words, e.g. "ABC-123 (the property counts in the class view)"; work without a ticket key by its topic only. A daily never holds commit SHAs, branch names, file paths, counts of commits ahead or behind, or the words commit, push, rebase, merge, branch, master or main in any spelling.',
    '- Done means merged: only my commits in daily[].commits with landed: true and the jobs in daily[].jobs with state "merged" count as done (the factory\'s work for me counts as mine). Work that is not merged is never done, whatever its commits say.',
    '- yesterday: what was done yesterday: the landed commits dated in daily_days.yesterday and the merged jobs whose `at` is in it. today_done: the same for daily_days.today. Each holds at most 5 items, grouped by theme: topic, the theme in two to five words; text, one plain sentence of what changed for the product\'s users or the team; tickets, the keys of the work in the item exactly as in the data (a commit\'s ticket, a job\'s ticket), each once, [] for work without a key. Ticket keys go only in tickets, never in topic or text. [] when nothing was done.',
    '- problems: what blocks or risks my work, in plain words, only from daily[].open_branches (the live ones), from the data on those branches (behind, overlap, hit_by): my work needs the latest changes and touches the same area as work that landed (name the area: the translations, the class tests), so a conflict is likely; a change waiting for a review; a colleague\'s work on the same feature. Not a problem: being behind with nothing shared, duplicate or local-only commits. Each item names the ticket as above. [] when there is none.',
    '- plan: one plain step per problem, only from daily[].open_branches (the live ones) ("update ABC-124 with the latest changes and settle the translations"); [] when problems is [].',
    '- next: only what I will do today, the work still ahead, never what is done (that is today_done): each "<key> (<topic>): <what I will do>".',
    '',
    `Today: ${today}.`,
    '',
    '<git_data>',
    JSON.stringify(data),
    '</git_data>',
  ].join('\n');
}

// The prompt of a stop's plain explanation: the rules, then the stop's data as JSON
// (src/explain.ts builds and caps it): the Task's title and goal, the stop's code and message, the
// ledger entries of the stop, the last Report's Done and Open questions, the user's own messages and
// the stop's real answers. The model has no tools but the structured output; it explains and
// recommends, it never decides or acts.
export function explainPrompt(language: string, data: unknown): string {
  return [
    'A job of the Software Factory stopped and waits for the user. Explain to the user, in plain words, what is needed from them, from the data below only. You have no tools besides the structured output. You explain and recommend; you never decide or act.',
    '',
    'Rules:',
    `- Write every text in ${language}: short sentences, plain words, for a reader who did not follow the job and may not be a developer.`,
    '- No ledger ids (R5), acceptance-criterion numbers (AC3), function or variable names, unless the user must type one or find a button by it. Name a file only when the user needs it to find the thing.',
    '- Facts only from the data. Mark a guess with "likely".',
    '- The data: task (the Task file\'s title and goal), stop (the code and the factory\'s message), entries (the findings the stop is about: each with its problem, what was expected, the Implementer\'s response and any dispute), report (the Implementer\'s last Report: what it did and its open questions), your_messages (what the user told the job lately), answers (the only answers the user has: each a button label and its sf command).',
    '- headline: one sentence, at most 140 characters: what is needed from the user.',
    '- explanation: at most 120 words, short sentences: what the user would see in the product (a concrete example), what was planned, what happened, and why the job cannot decide alone.',
    '- choices: 1 to 4 items: choice, what the user can do in plain words; effect, what then happens; recommended, true for exactly one choice and false for the others. Each choice is made with the answers given: name a button by its label, or the command when the user must type it. A label that ends with a finding\'s id in brackets ("Must fix (R5)") is the button next to that finding on the page: say so, with the label\'s words untranslated and the id ("the Must fix button next to R5"). Never invent a button, a command or an action that the answers do not contain.',
    '- recommendation: one sentence: which choice and why. When the case is rare or narrow, recommend the simplest choice.',
    '',
    '<stop_data>',
    JSON.stringify(data),
    '</stop_data>',
  ].join('\n');
}
