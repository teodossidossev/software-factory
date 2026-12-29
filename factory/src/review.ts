// Builds the Claude review prompt and runs structured sessions, which only read, but for one folder
// that a guarded launch may give them to write in.
// Keep personal instructions and auto-memory out of the review.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { McpServerConfig, Options, SandboxSettings, SDKMessage, SDKResultMessage, SettingSource } from '@anthropic-ai/claude-agent-sdk';
import * as z from 'zod/v4';
import { type PromptImage, promptInput } from './attachments.js';
import { type ClaudeAttemptUsage, claudeUsage } from './claude-usage.js';
import type { ReviewEffort } from './config.js';
import { type DecisionDocs, reviewDecisionLines } from './decisions.js';
import { FactoryError } from './errors.js';
import type { AgentHold, AgentLaunch } from './execution/workflow-agent-launch.js';
import { type ClaudeTmp, makeSessionTmp, removeSessionTmp } from './host-tmp.js';
import type { UserMessage } from './job-stream.js';
import type { FileChange, GateRecord, ReviewRecord } from './jobs.js';
import { type FixItem, fixItemLine, LEDGER_REF, type LedgerEntry, SCOPE_PROBLEM, SENSITIVE_PROBLEM, settledLines } from './ledger.js';
import { handbookSection, USER_DECISIONS_RULE, userDecisionLines } from './prompts.js';
import { acceptedLines, type DeltaMaterial, deltaLines, OUTSIDE_DELTA, OUTSIDE_DELTA_DESCRIPTION } from './review-delta.js';
import { ENV_FILE_RULES } from './rules.js';
import { absoluteRule, cliRuleList, guardsWritesTo, PATH_DENIAL_UNREPRESENTABLE, type PathDenials, type SandboxDenials, withSandboxDenials } from './sandbox-denials.js';
import { jobSessionSettings, sessionEnvironment, withSandboxEnvDenials } from './session.js';
import { SKILL_BLOCKS_LINE, skillBlocksOf, type SkillNames } from './skills.js';
import { TASK_DIR } from './task-file.js';

export const REVIEWER = 'claude';
export const MAX_REVIEW_PATCH_BYTES = 256 * 1024;
export const REVIEW_TOOLS = ['Read', 'Grep', 'Glob'];
// The tool allowlist covers built-ins. Block MCP tools too unless servers are supplied.
export const REVIEW_DENIED_TOOLS = ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'mcp__*', ...ENV_FILE_RULES];
const WRITER_TOOLS = ['Write', 'Edit'];

// What a session that leaves files may do unasked: read, as the guard allows it, answer, and write
// below its own folder. Every other call is denied.
export function writerAllowedTools(folder: string): string[] {
  const allowed = [...REVIEW_TOOLS, 'StructuredOutput', ...WRITER_TOOLS.map((tool) => `${tool}(${absoluteRule(folder)}/**)`)];
  if (!isAbsolute(folder) || cliRuleList(allowed).join('\n') !== allowed.join('\n')) {
    throw new FactoryError(PATH_DENIAL_UNREPRESENTABLE, `The folder for a session's files cannot be written as a permission rule Claude Code reads whole, so no session starts: ${JSON.stringify(folder)}.`);
  }
  return allowed;
}

export const SEVERITIES = ['blocker', 'major', 'nit'] as const;
export type Severity = (typeof SEVERITIES)[number];
export const SEVERITY_DEFINITIONS: Record<Severity, string> = {
  blocker: "the change is wrong, unsafe or breaks the Task's acceptance",
  major: 'a real defect or a Task requirement not met, but contained',
  nit: 'style, naming, wording, a narrower variant of a risk already accepted, a nice-to-have',
};
const reviewItem = z.strictObject({
  path: z.string().describe('The file the item is about.'),
  problem: z.string().describe('What is wrong.'),
  expected: z.string().describe('What is expected instead.'),
  severity: z.enum(SEVERITIES).describe(SEVERITIES.map((severity) => `${severity}: ${SEVERITY_DEFINITIONS[severity]}`).join('; ')),
  reopens: z.string().regex(LEDGER_REF).default('').describe('The ledger id of the settled finding this item reopens (only when the settlement is wrong by evidence in the worktree; say why in problem), or "".'),
  caused_by: z.string().regex(LEDGER_REF).default('').describe('The ledger id of the fix whose change caused this item, or "".'),
  // The gate schema requires this field. Stored verdicts omit it when no reason was given.
  outside_delta: z.enum(OUTSIDE_DELTA).optional().describe(OUTSIDE_DELTA_DESCRIPTION),
});
export const reviewOutput = z.strictObject({
  verdict: z.enum(['clean', 'fix']),
  summary: z.string().describe('Why, including every undeclared sensitive or out-of-scope path accepted.'),
  items: z.array(reviewItem),
  // The stored field also includes accepted out-of-scope paths.
  accepted_sensitive: z.array(z.string()).describe('The undeclared sensitive or out-of-scope paths you accept, each justified in summary.'),
});
// Stored items may omit reopens and caused_by. Both default to an empty string on validation.
export type ReviewItem = z.input<typeof reviewItem>;
export type ReviewOutput = Omit<z.output<typeof reviewOutput>, 'items'> & { items: ReviewItem[] };
// Emit draft-07 and strip $schema because the CLI rejects Zod's default schema declaration.
const { $schema: _draft, ...reviewSchema } = z.toJSONSchema(reviewOutput, { target: 'draft-7' });
export const REVIEW_SCHEMA: Record<string, unknown> = reviewSchema;

export const MAX_REVIEW_METHOD_BYTES = 32 * 1024;
// The digest covers the original skill file bytes.
export type ReviewMethod = 'none' | { path: string; sha256: string };
export const REVIEW_METHOD_LINES = [
  '- Follow the review method below (the user\'s code-review skill), adapted to this review: do not spawn sub-agents and do not ask for a fixed point or a spec. The fixed point is the base commit; the spec is the Task file and the user\'s messages; the standards are the documents the method names plus the rules below. Cover the Spec axis first, then the Standards axis.',
  '- Begin each item\'s `problem` with `Spec:`, `Standards:` or `Decision:`.',
  '- A baseline smell is always a `nit`, never `major` or `blocker`. A breach of a documented standard or of the Task keeps the severities below.',
  '- The change is the uncommitted worktree against the base commit (`git diff <base>`, or the Patch below), not `<fixed-point>...HEAD`; do not stop on an empty `...HEAD` diff.',
  '- Answer only with the output schema: no `## Standards`/`## Spec` report, no word limits.',
  '- Ignore the issue-tracker and setup instructions.',
];

// Strip the skill's front matter from the prompt. Hash the full file for the record.
export async function readReviewMethod(path: string | undefined): Promise<{ method: string; review_method: ReviewMethod }> {
  if (path === undefined) {
    return { method: '', review_method: 'none' };
  }
  let raw: Buffer;
  try {
    raw = await readFile(path);
  } catch { // a missing or unreadable skill leaves the review without a method
    return { method: '', review_method: 'none' };
  }
  const review_method = { path, sha256: createHash('sha256').update(raw).digest('hex') };
  const body = Buffer.from(raw.toString('utf8').replace(/^---\r?\n[\s\S]*?\r?\n---[^\S\n]*(?:\r?\n|$)/, '').trim());
  if (body.length <= MAX_REVIEW_METHOD_BYTES) {
    return { method: body.toString('utf8'), review_method };
  }
  const note = `(The method is cut here: the file has ${raw.length} bytes, the prompt takes ${MAX_REVIEW_METHOD_BYTES}.)`;
  return { method: `${cutBuffer(body, MAX_REVIEW_METHOD_BYTES)}\n${note}`, review_method };
}

export type RecordedSkills = SkillNames & { review_method: ReviewMethod };

// Read the role's pinned skills from the job folder so sync cannot change them.
// An explicit SF_REVIEW_SKILL overrides the pinned method. An empty override disables it.
export async function reviewerSkills(job: { folder: string; roles: Record<'claude_review' | 'codex_gate', string[]> }, role: 'claude_review' | 'codex_gate', reviewSkill: string | undefined, set = false): Promise<{ method: string; review_method: ReviewMethod; skillBlocks: string; recorded: RecordedSkills }> {
  const chosen = job.roles[role];
  const blocks = await skillBlocksOf(job.folder, chosen.filter((name) => name !== 'code-review'));
  const method = await readReviewMethod(set || reviewSkill === undefined ? reviewSkill : chosen.includes('code-review') ? join(job.folder, 'code-review', 'SKILL.md') : undefined);
  return { ...method, skillBlocks: blocks.text, recorded: { review_method: method.review_method, ...blocks.names } };
}

export interface ReviewInput {
  ticket: string;
  iteration: number;
  // Use the Task copy the Implementer saw so later edits cannot change the review's scope.
  task: string;
  report: string;
  patch: Buffer;
  patchTruncated: boolean;
  files: FileChange[] | undefined;
  handbook: string;
  ledger?: LedgerEntry[];
  rules?: string;
  userMessages?: UserMessage[]; // Oldest first.
  checkNotes?: string;
  method?: string;
  review_method?: ReviewMethod;
  skillBlocks?: string;
  decision_docs?: DecisionDocs;
  delta?: DeltaMaterial;
  // A configured test command makes the full suite the factory's responsibility.
  testCommand?: boolean;
}

export const TEST_COMMAND_REVIEW_LINE = "- The factory runs the workspace's test command itself once the reviews are clean, and a failure comes back to the Implementer as a Tests Fix: a Report without a run of the whole suite is expected, and is not a finding.";

export const CHECK_NOTES_REVIEW_LINE = "- The notes in <task_check_notes> (below) are the findings the check of the Task file left open, as the Implementer got them with its first message: advice, not the user's decisions. A change that follows a note does not depart from the Task for that, unless it goes against a decision of the Task file or a message of the user. A path outside the Task's scope that a note asks for has a reason tied to the Task: name it in accepted_sensitive and cite the note in summary. A note the change does not follow is not an item by itself: judge that place by the Task file.";

// Back up over UTF-8 continuation bytes so the cut cannot split a character.
export function cutBuffer(buffer: Buffer, maxBytes: number): string {
  let end = maxBytes;
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buffer.subarray(0, end).toString('utf8');
}

function pathLines(files: FileChange[] | undefined): string[] {
  if (files === undefined) {
    return ['Not recorded for this iteration; see the changed files in the Report.'];
  }
  const lines = [
    ...files.filter((change) => change.sensitive === 'undeclared').map((change) => `- sensitive, undeclared: ${change.path}`),
    ...files.filter((change) => change.sensitive === 'declared').map((change) => `- sensitive, declared by may_touch: ${change.path}`),
    ...files.filter((change) => change.scope === 'out').map((change) => `- outside the Task's scope: ${change.path}`),
    ...files.filter((change) => change.status === 'deleted').map((change) => `- deleted: ${change.path}`),
  ];
  return lines.length > 0 ? lines : ['None.'];
}

// Warn if the diff text was cut upstream, even when what remains fits inline.
function inlineBlock(open: string, close: string, what: string, text: Buffer, cutBefore = false): string[] {
  const shown = Math.min(text.length, MAX_REVIEW_PATCH_BYTES);
  return [
    ...(cutBefore || shown < text.length ? [`Note: ${what} has ${cutBefore ? 'more than ' : ''}${text.length} bytes; only the first ${shown} are below. Read the changed files in the worktree for the rest.`] : []),
    open, cutBuffer(text, shown).trimEnd(), close,
  ];
}

function deltaBlocks(delta: DeltaMaterial): string[] {
  return [
    ...inlineBlock(`<delta_patch from="${delta.from}">`, '</delta_patch>', 'The delta', delta.patch, delta.patchCut),
    ...(delta.wholePaths.length > 0 ? ['', ...inlineBlock('<patch>', '</patch>', 'The whole sections of the security-relevant paths', delta.whole)] : []),
    '',
    '<accepted_change>',
    ...acceptedLines(delta.change),
    '</accepted_change>',
  ];
}

export function reviewPrompt(input: ReviewInput): string {
  return [
    `Code review of iteration ${input.iteration} of ticket ${input.ticket}. You review; you change nothing.`,
    'The current directory is the job\'s worktree: it holds the change of this iteration, not committed. Your tools are Read, Grep and Glob; nothing else is available.',
    ...reviewBody(input),
  ].join('\n');
}

export function reviewBody(input: ReviewInput): string[] {
  const { ticket, delta } = input;
  const rules = input.rules ?? '';
  const method = input.method ?? '';
  const checkNotes = (input.checkNotes ?? '').trimEnd();
  const cut = input.patch.length > MAX_REVIEW_PATCH_BYTES;
  const notes: string[] = [];
  if (cut) {
    notes.push(`The Patch has ${input.patch.length} bytes; only the first ${MAX_REVIEW_PATCH_BYTES} are below. Read the changed files in the worktree for the rest.`);
  }
  if (input.patchTruncated) {
    notes.push('The published Patch was cut at its size limit. Read the changed files in the worktree for the rest.');
  }
  return [
    '',
    ...(delta !== undefined ? deltaLines(delta) : []),
    '- Verify the claims of the Report against the files. Do not trust them.',
    ...(input.testCommand === true ? [TEST_COMMAND_REVIEW_LINE] : []),
    `- Review the change against the Task file (${TASK_DIR}/${ticket}.md, below), its \`## Review brief\` section when it has one, and the repository standards: AGENTS.md, CLAUDE.md and the docs you find.`,
    ...(rules !== '' ? ['- A review item that is a rule violation names the rule\'s file (and heading) in `problem`.'] : []),
    `${USER_DECISIONS_RULE} A change that does what a message asked is not an item, nor is a Task requirement the message replaced; a message the change does not follow is one, citing the message in problem.`,
    ...(checkNotes !== '' ? [CHECK_NOTES_REVIEW_LINE] : []),
    '- Follow the review rules below (the Handbook\'s).',
    '- Give every item a severity:',
    ...SEVERITIES.map((severity) => `  - \`${severity}\`: ${SEVERITY_DEFINITIONS[severity]}.`),
    '- Return `fix` with concrete items (path, what is wrong, what is expected, severity) when at least one item is a blocker or major; otherwise `clean`, with any nits as its items. The factory acts on the items, whatever the verdict says: a blocker or major item makes a fix, and a `fix` with nits only counts as `clean`. Nits are recorded, never block, and the Implementer may leave them.',
    '- An undeclared sensitive path, or a path outside the Task\'s scope, stays only when you name it in accepted_sensitive and justify it in summary; otherwise it becomes a major fix item, whatever severity you give it. Accept a path outside the scope only for a reason tied to the Task.',
    `- ${TASK_DIR}/ is the factory's folder (the Task file, the Implementer's steps checklist ${TASK_DIR}/${ticket}.steps.md): it is not part of the change, so never review its files or count them as changed, undeclared or out-of-scope paths.`,
    '- The settled findings below (<settled_findings>) are the ledger\'s entries already settled: fixed, contested with evidence, escalated, left (a nit), accepted by the user (accepted_risk) or to be fixed by the user\'s decision (user_fix). Do not raise a settled finding again, nor a narrower variant of it. An accepted risk stays settled: if you report the same defect again, even in different words, set `reopens` to its id. Raise it only when the settlement is wrong by evidence in the worktree; then set `reopens` to its id and say why in problem. An item that reopens an accepted risk is dropped: the user decided.',
    '- Set `caused_by` to the id of the fix whose change caused the item. `reopens` and `caused_by` are each a ledger id or "".',
    '',
    ...(method !== '' ? [...REVIEW_METHOD_LINES, '<review_method>', method, '</review_method>', ''] : []),
    ...(input.skillBlocks !== undefined && input.skillBlocks !== '' ? [SKILL_BLOCKS_LINE, input.skillBlocks, ''] : []),
    handbookSection(input.handbook, '## Review rules'),
    '',
    ...(rules !== '' ? [rules.trimEnd(), ''] : []),
    `<task_file path="${TASK_DIR}/${ticket}.md">`,
    input.task.trimEnd(),
    '</task_file>',
    '',
    ...(checkNotes !== '' ? [checkNotes, ''] : []),
    '<user_decisions>',
    ...userDecisionLines(input.userMessages ?? []),
    '</user_decisions>',
    '',
    '<report>',
    input.report.trimEnd(),
    '</report>',
    '',
    '<marked_paths>',
    ...pathLines(delta !== undefined ? delta.marked : input.files),
    '</marked_paths>',
    '',
    '<settled_findings>',
    ...settledLines(input.ledger ?? []),
    '</settled_findings>',
    '',
    ...(delta !== undefined ? deltaBlocks(delta) : [
      ...notes.map((note) => `Note: ${note}`),
      '<patch>',
      (cut ? cutBuffer(input.patch, MAX_REVIEW_PATCH_BYTES) : input.patch.toString('utf8')).trimEnd(),
      '</patch>',
    ]),
    ...reviewDecisionLines(input.decision_docs),
  ];
}

export interface ReviewOptions {
  cwd: string;
  claudePath: string | undefined;
  sandbox: SandboxSettings | undefined;
  model: string | undefined;
  effort?: ReviewEffort | undefined; // Undefined uses the model default.
  maxTurns: number;
  signal: AbortSignal;
  // Await messages in order. A rejected callback is logged and the session continues.
  onMessage?: (message: SDKMessage) => Promise<void>;
  images?: PromptImage[] | undefined;
  // Build path denials for the session's temporary folder. If this fails, launch is refused.
  pathDenials?: ((sessionTmp: string) => Promise<PathDenials>) | undefined;
  deny?: string[] | undefined;
  filesystem?: SandboxDenials | undefined;
  claudeTmp?: ClaudeTmp | undefined;
  hooks?: Options['hooks'];
  sessionTmp?: string | undefined; // Sets CLAUDE_CODE_TMPDIR.
  // An empty list leaves only the SDK's structured-output tool.
  tools?: string[];
  // An empty list skips user, project and local setting sources.
  settingSources?: SettingSource[];
  // Explicit MCP servers use dontAsk with the given tool allowlist.
  mcp?: { servers: Record<string, McpServerConfig>; allowedTools: string[] } | undefined;
  spawnClaudeCodeProcess?: Options['spawnClaudeCodeProcess'];
  agentLaunch?: AgentLaunch | undefined;
  // The one folder where the session may write. A guarded launch sets it from what it mounts.
  writes?: string | undefined;
}

// Project instructions can load from the worktree's ancestor directories too.
const PROJECT_INSTRUCTION_FILES = ['CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.md', '.claude/AGENTS.md', '.claude/rules/**'];

const literalPattern = (path: string): string => path.replace(/[\\*?[\]{}()!+@|]/g, '\\$&');

export function outsideInstructionFiles(cwd: string): string[] {
  const patterns: string[] = [];
  let dir = resolve(cwd);
  while (dirname(dir) !== dir) {
    dir = dirname(dir);
    patterns.push(...PROJECT_INSTRUCTION_FILES.map((file) => `${literalPattern(dir === '/' ? '' : dir)}/${file}`));
  }
  return patterns;
}

export function reviewSessionOptions(options: Omit<ReviewOptions, 'onMessage' | 'signal' | 'pathDenials'>, abortController: AbortController): Options {
  return readOnlySessionOptions(options, abortController, REVIEW_SCHEMA);
}

// Use strict MCP config so only explicit servers load.
// Exclude ancestor instructions. The CLI loads auto-memory regardless of settingSources.
// Disable hooks from settings files. The session can supply its own guards.
// A session that writes files loads no settings: a rule in them could widen what it may write.
export function readOnlySessionOptions(
  options: Omit<ReviewOptions, 'onMessage' | 'signal' | 'pathDenials'>, abortController: AbortController, schema: Record<string, unknown>, deny: readonly string[] = [],
  sessionHooks?: Options['hooks'],
): Options {
  // Derive sandbox credential denials from the same environment the CLI receives.
  const environment = sessionEnvironment();
  const sandbox = withSandboxEnvDenials(withSandboxDenials(options.sandbox, options.filesystem, options.claudeTmp), environment);
  const hooks = mergeHooks(sessionHooks, options.hooks);
  const allowedTools = options.writes === undefined ? options.mcp?.allowedTools : writerAllowedTools(options.writes);
  const granted = options.writes !== undefined ? WRITER_TOOLS : options.mcp !== undefined ? ['mcp__*'] : [];
  return {
    abortController,
    cwd: options.cwd,
    permissionMode: allowedTools !== undefined ? 'dontAsk' : 'auto',
    settingSources: options.writes !== undefined ? [] : options.settingSources ?? ['project'],
    settings: { claudeMdExcludes: outsideInstructionFiles(options.cwd), ...jobSessionSettings(environment) },
    tools: options.writes !== undefined ? [...REVIEW_TOOLS, ...WRITER_TOOLS] : options.tools ?? REVIEW_TOOLS,
    disallowedTools: [...REVIEW_DENIED_TOOLS.filter((rule) => !granted.includes(rule)), ...deny, ...(options.deny ?? [])],
    strictMcpConfig: true,
    mcpServers: options.mcp?.servers ?? {},
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    outputFormat: { type: 'json_schema', schema },
    maxTurns: options.maxTurns,
    // Ask the CLI to return startup failures as result messages.
    env: {
      ...environment, CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      ...(options.sessionTmp !== undefined ? { CLAUDE_CODE_TMPDIR: options.sessionTmp } : {}),
    },
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.effort !== undefined ? { effort: options.effort } : {}),
    ...(options.claudePath !== undefined ? { pathToClaudeCodeExecutable: options.claudePath } : {}),
    ...(hooks !== undefined ? { hooks } : {}),
    ...(options.spawnClaudeCodeProcess !== undefined ? { spawnClaudeCodeProcess: options.spawnClaudeCodeProcess } : {}),
  };
}

// Append the second list of hook matchers for each event so both sets of hooks are kept.
export function mergeHooks(first: Options['hooks'], second: Options['hooks']): Options['hooks'] {
  if (first === undefined || second === undefined) {
    return first ?? second;
  }
  const merged: NonNullable<Options['hooks']> = { ...first };
  for (const [event, matchers] of Object.entries(second) as Array<[keyof typeof merged, NonNullable<typeof merged[keyof typeof merged]>]>) {
    merged[event] = [...(first[event] ?? []), ...matchers];
  }
  return merged;
}

export type ReviewOutcome =
  | { ok: true; output: ReviewOutput; costUsd: number | null; startedAt: string; endedAt: string; model?: string | null }
  | { ok: false; message: string; startedAt: string; endedAt: string; model?: string | null; hold?: AgentHold };

export function issues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`).join('; ');
}

export interface StructuredSession<T> {
  schema: Record<string, unknown>;
  output: z.ZodType<T>;
  noun: string;
  outputNoun: string;
  deny?: readonly string[];
  hooks?: Options['hooks'];
}

// Usage is omitted when the local session never called query. Null means no usable measurements.
export type StructuredOutcome<T> =
  | { ok: true; output: T; costUsd: number | null; usage?: ClaudeAttemptUsage | null; model: string | null; startedAt: string; endedAt: string }
  | { ok: false; message: string; usage?: ClaudeAttemptUsage | null; model: string | null; startedAt: string; endedAt: string; hold?: AgentHold };

// Local launch and session failures return a failed outcome. Path denial errors propagate, and so does
// the refusal of a session that writes files without its mounts or its guard.
// Attempt to remove the temporary folder even when building path denials fails.
// Guarded launches can also propagate cleanup errors.
export async function runStructuredSession<T>(prompt: string, options: ReviewOptions, session: StructuredSession<T>): Promise<StructuredOutcome<T>> {
  if (options.agentLaunch !== undefined) {
    // Import lazily because agent-runs imports this module.
    const { runGuardedStructured } = await import('./execution/agent-runs.js');
    return runGuardedStructured(prompt, { ...options, agentLaunch: options.agentLaunch }, session);
  }
  const startedAt = new Date().toISOString();
  let sessionTmp: string;
  try {
    sessionTmp = await makeSessionTmp();
  } catch (error) {
    const message = `The ${session.noun} session could not make its temporary folder: ${error instanceof Error ? error.message : String(error)}`;
    return { ok: false, message: message.slice(0, 1000), model: null, startedAt, endedAt: new Date().toISOString() };
  }
  try {
    const denials = await options.pathDenials?.(sessionTmp);
    if (options.writes !== undefined && (options.spawnClaudeCodeProcess === undefined || !guardsWritesTo(denials?.hooks, options.writes))) {
      throw new Error(`the ${session.noun} session writes files, and its mounts or the file-tool guard of its folder are missing`);
    }
    const built: ReviewOptions = denials === undefined ? { ...options, sessionTmp } : {
      ...options, sessionTmp, deny: [...(options.deny ?? []), ...denials.tools], filesystem: denials.sandbox, claudeTmp: denials.claudeTmp, hooks: mergeHooks(options.hooks, denials.hooks),
    };
    return await runSession(prompt, built, session, startedAt);
  } finally {
    await removeSessionTmp(sessionTmp);
  }
}

// Save usage before calling the message callback so it survives a later stream failure.
async function runSession<T>(prompt: string, options: ReviewOptions, session: StructuredSession<T>, startedAt: string): Promise<StructuredOutcome<T>> {
  const { noun } = session;
  let model: string | null = null;
  let usage: ClaudeAttemptUsage | null | undefined;
  const failed = (message: string): StructuredOutcome<T> => ({ ok: false, message: message.slice(0, 1000), ...(usage === undefined ? {} : { usage }), model, startedAt, endedAt: new Date().toISOString() });
  const abortController = new AbortController();
  const onAbort = (): void => abortController.abort();
  options.signal.addEventListener('abort', onAbort, { once: true });
  let result: SDKResultMessage | undefined;
  let input: Awaited<ReturnType<typeof promptInput>> | undefined;
  try {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    input = await promptInput(prompt, options.images);
    if (options.signal.aborted) {
      return failed(`The ${noun} was cancelled before it started.`);
    }
    usage = null;
    const messages = query({ prompt: input.prompt, options: readOnlySessionOptions(options, abortController, session.schema, session.deny, session.hooks) });
    for await (const message of messages) {
      if (message.type === 'result') {
        const measured = claudeUsage(message);
        usage = measured.tokens === null && measured.costUsd === null ? null : measured;
      }
      await options.onMessage?.(message).catch((error: unknown) => console.error(error));
      if (message.type === 'system' && message.subtype === 'init' && typeof message.model === 'string' && message.model !== '') {
        model = message.model;
      }
      if (message.type === 'result') {
        result = message;
        input.done();
      }
    }
  } catch (error) {
    return failed(`The ${noun} session failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    input?.done();
    options.signal.removeEventListener('abort', onAbort);
    // End the child process even if the stream stopped early.
    abortController.abort();
  }
  if (result === undefined) {
    return failed(`The ${noun} ended without a result.`);
  }
  if (result.subtype !== 'success' || result.is_error) {
    const detail = result.subtype === 'success' ? result.result : result.errors.join('; ');
    return failed(`The ${noun} ended with ${result.subtype}: ${detail}`.trim());
  }
  if (result.structured_output === undefined || result.structured_output === null) {
    return failed(`The ${noun} returned no structured output.`);
  }
  const parsed = session.output.safeParse(result.structured_output);
  if (!parsed.success) {
    return failed(`The ${noun} returned an invalid ${session.outputNoun}: ${issues(parsed.error)}`);
  }
  return { ok: true, output: parsed.data, costUsd: result.total_cost_usd ?? null, usage: usage ?? null, model, startedAt, endedAt: new Date().toISOString() };
}

export async function runReview(prompt: string, options: ReviewOptions): Promise<ReviewOutcome> {
  const outcome = await runStructuredSession(prompt, options, { schema: REVIEW_SCHEMA, output: reviewOutput, noun: 'review', outputNoun: 'verdict' });
  const { startedAt, endedAt, model } = outcome;
  if (!outcome.ok) {
    return { ok: false, message: outcome.message, startedAt, endedAt, model, ...(outcome.hold !== undefined ? { hold: outcome.hold } : {}) };
  }
  if (outcome.output.verdict === 'fix' && outcome.output.items.length === 0) {
    return { ok: false, message: 'The review returned fix without items.', startedAt, endedAt, model };
  }
  return { ok: true, output: outcome.output, costUsd: outcome.costUsd, startedAt, endedAt, model };
}

export const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

export function itemLine(item: ReviewItem): string {
  return `[${item.severity}] \`${oneLine(item.path)}\`: ${oneLine(item.problem)} Expected: ${oneLine(item.expected)}`;
}

const reviewBy = (by: string, summary: string): string => `Review by ${by}: ${oneLine(summary) || 'see the items.'}`;

export function fixContent(summary: string, items: FixItem[], by = 'Claude'): string {
  return fixBody([reviewBy(by, summary)], items);
}

export function jointFixContent(claude: string, gate: string, items: FixItem[]): string {
  return fixBody([reviewBy('Claude', claude), reviewBy('Codex', gate)], items);
}

// No reviewer has run for this Fix, so it names none.
export function earlyFixContent(items: FixItem[]): string {
  return fixBody(["The workspace's checks found this before the reviews."], items);
}

function fixBody(leads: string[], items: FixItem[]): string {
  // A user decision makes even a nit mandatory.
  const optional = items.filter((fixItem) => fixItem.item.severity === 'nit' && fixItem.userNote === undefined);
  const blockers = items.filter((fixItem) => !optional.includes(fixItem));
  return [
    ...leads,
    '',
    ...blockers.map((fixItem, index) => `${index + 1}. ${fixItemLine(fixItem)}`),
    ...(optional.length > 0 ? ['', 'Nits (optional):', ...optional.map((fixItem, index) => `${blockers.length + index + 1}. ${fixItemLine(fixItem)}`)] : []),
  ].join('\n');
}

export function sensitiveItem(path: string): ReviewItem {
  return { path, problem: SENSITIVE_PROBLEM, expected: 'Remove it, or justify it in the Report.', severity: 'major' };
}

export function scopeItem(path: string): ReviewItem {
  return { path, problem: SCOPE_PROBLEM, expected: 'Remove the change, or justify it in the Report.', severity: 'major' };
}

// A path can raise both findings. Accepting the path settles both for this round.
// Earlier acceptance covers scope only. Sensitive paths need acceptance each round.
export function unacceptedItems(files: FileChange[], accepted: readonly string[], acceptedBefore: readonly string[] = []): ReviewItem[] {
  const open = files.filter((change) => !accepted.includes(change.path));
  return [
    ...open.filter((change) => change.sensitive === 'undeclared').map((change) => sensitiveItem(change.path)),
    ...open.filter((change) => change.scope === 'out' && !acceptedBefore.includes(change.path)).map((change) => scopeItem(change.path)),
  ];
}

// Earlier verdicts count for path acceptance even if their round's outcome was never applied.
export async function acceptedBefore(iteration: number, read: (n: number) => Promise<{ review?: ReviewRecord; gate?: GateRecord }>): Promise<string[]> {
  const paths = new Set<string>();
  for (let n = 1; n < iteration; n += 1) {
    let records: { review?: ReviewRecord; gate?: GateRecord };
    try {
      records = await read(n);
    } catch (error) {
      console.error(error);
      continue;
    }
    for (const record of [records.review, records.gate]) {
      if (record !== undefined && 'verdict' in record) {
        record.accepted_sensitive.forEach((path) => paths.add(path));
      }
    }
  }
  return [...paths];
}

// Read each record independently so a failure preserves the other reviewer's acceptances.
export async function eachRecord(review: () => Promise<ReviewRecord | undefined>, gate: () => Promise<GateRecord | undefined>): Promise<{ review?: ReviewRecord; gate?: GateRecord }> {
  const skipped = (error: unknown): undefined => {
    console.error(error);
    return undefined;
  };
  return { review: await Promise.resolve().then(review).catch(skipped), gate: await Promise.resolve().then(gate).catch(skipped) };
}

export const blocking = (items: ReviewItem[]): ReviewItem[] => items.filter((item) => item.severity !== 'nit');
export const nits = (items: ReviewItem[]): ReviewItem[] => items.filter((item) => item.severity === 'nit');

export type Verdict = 'clean' | 'fix';

export function actedVerdict(output: { items: ReviewItem[] }): Verdict {
  return blocking(output.items).length > 0 ? 'fix' : 'clean';
}

// Derive the effective verdict from the findings so a reviewer's label cannot bypass a blocker.
export function decide(output: { items: ReviewItem[] }, unaccepted: ReviewItem[]): { verdict: Verdict; items: ReviewItem[] } {
  const own = blocking(output.items);
  if (own.length === 0 && unaccepted.length === 0) {
    return { verdict: 'clean', items: [] };
  }
  return { verdict: 'fix', items: [...own, ...unaccepted, ...nits(output.items)] };
}

export function uniqueNits(outputs: Array<{ items: ReviewItem[] }>): ReviewItem[] {
  const seen = new Set<string>();
  const result: ReviewItem[] = [];
  for (const item of outputs.flatMap((output) => nits(output.items))) {
    const key = `${oneLine(item.path)}\n${oneLine(item.problem)}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(item);
    }
  }
  return result;
}
